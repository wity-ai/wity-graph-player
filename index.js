/**
 * @wity/graph-player
 *
 * Temporal simulation engine — replays a graph snapshot progressively,
 * emitting events as nodes/edges appear and as occurant lifecycle
 * timestamps are crossed.
 *
 * Works with any presentation layer. The player owns only scheduling
 * and event emission — no DOM, no rendering.
 *
 * Temporal fields (all optional, epoch ms):
 *   node.createdAt   — when the node appears          (continuant + occurant)
 *   node.startedAt   — when execution began            (occurant only)
 *   node.completedAt — when execution succeeded        (occurant only)
 *   node.erroredAt   — when execution failed           (occurant only)
 *   node.cancelledAt — when execution was cancelled    (occurant only)
 *   edge.createdAt   — when the edge appears; defaults to
 *                      max(src.createdAt, target.createdAt)
 *
 * Custom events:
 *   The snapshot may include an optional `events` array for any event type beyond
 *   nodes and edges — cursor movements, selections, agent signals, etc.
 *   Each entry: { type, t, payload?, actorId? }
 *   The player slots them into the timeline by `t` and emits them verbatim.
 *   `actorId` (if present) is merged into the emitted payload for convenience.
 *
 *   Example — simulated actor cursors:
 *     events: [
 *       { type: 'cursor:moved', actorId: 'user-1', t: 400,  payload: { x: 320, y: 210 } },
 *       { type: 'cursor:moved', actorId: 'user-1', t: 500,  payload: { x: 345, y: 225 } },
 *     ]
 *   Subscribe: player.on('cursor:moved', ({ actorId, x, y }) => presenceState.updateCursor(actorId, { x, y }))
 *
 * Events emitted:
 *   'node:appear'  { node }                — node should be added to the canvas
 *   'node:update'  { uid, status }         — occurant status transition
 *   'edge:appear'  { edge }                — edge should be drawn
 *   'reset'                                — player was reset to start
 *   'complete'                             — all events have fired
 *   [custom]       payload (+ actorId)     — any type from snapshot.events
 *
 * Playback modes (each divided by `speed`, which may change while playing: setSpeed):
 *   'sequential'  — ignores timestamps; fires each event after a fixed `interval` ms
 *   'speed'       — real timestamp gaps
 *   'realtime'    — exact real timestamp gaps (speed 1)
 *   'maxGap'      — real timestamp gaps, held between `minGap` and `maxGap` ms
 *
 * Order: nodes appear by createdAt; when no node has one, by the graph's structure instead — roots first, then each
 * node's children (by `edges`), what is left after — and their status events are not scheduled (nothing to anchor them).
 *
 * Seeking: seekTo(t) by time, seekToProgress(p) by how far through (0..1). appeared / nodeCount say how many nodes have
 * appeared of how many.
 *
 * Usage:
 *   const player = new GraphPlayer(snapshot, { mode: 'sequential', interval: 600, loop: true });
 *   player.on('node:appear', ({ node }) => canvas.addNode(node));
 *   player.on('edge:appear', ({ edge }) => canvas.addEdge(edge));
 *   player.on('node:update', ({ uid, status }) => canvas.setNodeStatus(uid, status));
 *   player.on('cursor:moved', ({ actorId, x, y }) => presenceState.updateCursor(actorId, { x, y }));
 *   player.on('complete', () => console.log('done'));
 *   player.play();
 */

import { EventBus } from '@wity/graph-headless';

export const NODE_STATUS = {
    CREATED:   'created',
    RUNNING:   'running',
    COMPLETED: 'completed',
    ERRORED:   'errored',
    CANCELLED: 'cancelled',
};

/**
 * Nodes with no times, in the order the graph's structure gives: roots (nothing leads to them) first, then each node's
 * children depth-first, then any left (in a cycle). Each gets createdAt = its place, so the timeline orders by it.
 */
function structuralOrder(nodes, edges) {
    const children = new Map(), led = new Set();
    for (const e of edges) {
        if (!children.has(e.srcUid)) children.set(e.srcUid, []);
        children.get(e.srcUid).push(e.targetUid);
        led.add(e.targetUid);
    }
    const byUid = new Map(nodes.map((n) => [n.uid, n])), seen = new Set(), out = [];
    const visit = (uid) => {
        if (seen.has(uid) || !byUid.has(uid)) return;
        seen.add(uid);
        out.push(byUid.get(uid));
        for (const c of children.get(uid) ?? []) visit(c);
    };
    nodes.filter((n) => !led.has(n.uid)).forEach((n) => visit(n.uid));
    nodes.forEach((n) => visit(n.uid));
    return out.map(({ startedAt, completedAt, erroredAt, cancelledAt, ...n }, i) => ({ ...n, createdAt: i }));
}

export class GraphPlayer extends EventBus {
    #events    = [];   // sorted array of { t, type, payload }
    #cursor    = 0;
    #timer     = null;
    #playing   = false;
    #options   = {};

    /**
     * @param {object}   snapshot
     * @param {object[]} snapshot.nodes
     * @param {object[]} snapshot.edges
     * @param {object[]} [snapshot.events]  Optional custom events slotted into the timeline.
     *                                      Each entry: { type, t, payload?, actorId? }
     *                                      `actorId` is merged into the emitted payload.
     * @param {object}   [options]
     * @param {'sequential'|'speed'|'realtime'|'maxGap'} [options.mode='sequential']
     * @param {number}   [options.speed=1]       speed multiplier (mode:'speed')
     * @param {number}   [options.maxGap=3000]   max gap in ms    (mode:'maxGap')
     * @param {number}   [options.minGap=0]      min gap in ms    (mode:'maxGap')
     * @param {number}   [options.interval=800]  fixed delay ms   (mode:'sequential')
     * @param {boolean}  [options.loop=false]
     * @param {number}   [options.loopDelay=2000]
     */
    constructor(snapshot, options = {}) {
        super();
        this.#options = {
            mode:      'sequential',
            speed:     1,
            maxGap:    3000,
            minGap:    0,
            interval:  800,
            loop:      false,
            loopDelay: 2000,
            ...options,
        };
        this.#events = this.#buildTimeline(snapshot);
    }

    play() {
        if (this.#playing) return;
        this.#playing = true;
        this.#tick();
    }

    pause() {
        this.#playing = false;
        clearTimeout(this.#timer);
        this.#timer = null;
    }

    reset() {
        this.pause();
        this.#cursor = 0;
        this.emit('reset');
    }

    get isPlaying()    { return this.#playing; }
    get speed()        { return this.#options.speed; }
    /** How many nodes have appeared, of how many. */
    get appeared()     { let n = 0; for (let i = 0; i < this.#cursor; i++) if (this.#events[i].type === 'node:appear') n++; return n; }
    get nodeCount()    { return this.#events.filter((e) => e.type === 'node:appear').length; }

    /** A new speed, taking effect from the next event. */
    setSpeed(speed) {
        if (!(speed > 0)) throw new Error('[graph-player] speed > 0');
        this.#options.speed = speed;
    }

    /** Seek to how far through (0..1): every event before that point is emitted at once, in order. */
    seekToProgress(p) {
        const target = Math.round(Math.min(1, Math.max(0, p)) * this.#events.length);
        const playing = this.#playing;
        this.pause();
        this.#cursor = 0;
        this.emit('reset');
        while (this.#cursor < target) {
            const ev = this.#events[this.#cursor++];
            this.emit(ev.type, ev.payload);
        }
        if (playing) this.play();
    }
    get eventCount()   { return this.#events.length; }
    get progress()     { return this.#events.length ? this.#cursor / this.#events.length : 0; }

    /** Epoch ms of the first event, or 0 if empty. */
    get startTime()    { return this.#events[0]?.t ?? 0; }

    /** Epoch ms of the last event, or 0 if empty. */
    get endTime()      { return this.#events[this.#events.length - 1]?.t ?? 0; }

    /** Duration in ms from first to last event. */
    get duration()     { return this.endTime - this.startTime; }

    /** Epoch ms of the current cursor position. */
    get currentTime()  { return this.#events[this.#cursor]?.t ?? this.endTime; }

    // ─── Seek ─────────────────────────────────────────────────────────────────

    /**
     * Seek to a specific timestamp. Emits all events up to and including `t`
     * synchronously, then parks the cursor at the next un-emitted event.
     *
     * Use with a GraphStore to materialise state at an arbitrary point in time:
     *   store.clear();
     *   player.seekTo(targetMs);
     *
     * @param {number} t  Target timestamp (epoch ms)
     */
    seekTo(t) {
        this.pause();
        this.#cursor = 0;
        this.emit('reset');

        while (this.#cursor < this.#events.length && this.#events[this.#cursor].t <= t) {
            const ev = this.#events[this.#cursor];
            this.emit(ev.type, ev.payload);
            this.#cursor++;
        }
    }

    // ─── Live / streaming ─────────────────────────────────────────────────────

    /**
     * Append new events into the timeline (for live/streaming data sources).
     * Events are merged into the existing sorted timeline by `t`.
     * If the player is currently playing, new events ahead of the cursor
     * will be reached naturally during playback.
     *
     * @param {object[]} newEvents  Array of { type, t, payload?, actorId? }
     */
    appendEvents(newEvents) {
        for (const ev of newEvents) {
            const payload = ev.actorId != null
                ? { actorId: ev.actorId, ...(ev.payload ?? {}) }
                : (ev.payload ?? {});
            const entry = { t: ev.t ?? 0, type: ev.type, payload };

            // Binary insert to maintain sort order
            let lo = 0, hi = this.#events.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (this.#events[mid].t <= entry.t) lo = mid + 1;
                else hi = mid;
            }
            this.#events.splice(lo, 0, entry);
        }
    }

    // ─── Private ──────────────────────────────────────────────────────────────

    #tick() {
        if (!this.#playing) return;

        if (this.#cursor >= this.#events.length) {
            this.#playing = false;
            this.emit('complete');
            if (this.#options.loop) {
                this.#timer = setTimeout(() => {
                    this.#cursor = 0;
                    this.#playing = true;
                    this.emit('reset');
                    this.#tick();
                }, this.#options.loopDelay);
            }
            return;
        }

        const current = this.#events[this.#cursor];
        this.emit(current.type, current.payload);
        this.#cursor++;

        const next = this.#events[this.#cursor];
        const delay = next ? this.#computeDelay(current.t, next.t) : 0;
        this.#timer = setTimeout(() => this.#tick(), delay);
    }

    #computeDelay(currentT, nextT) {
        const { mode, speed, maxGap, minGap, interval } = this.#options;
        if (mode === 'sequential') return interval / speed;

        const rawGap = Math.max(0, nextT - currentT);
        if (mode === 'realtime') return rawGap;
        if (mode === 'speed')    return rawGap / speed;
        if (mode === 'maxGap')   return Math.min(maxGap, Math.max(minGap, rawGap / speed));

        return interval / speed;
    }

    #buildTimeline(snapshot) {
        const edges    = snapshot.edges || [];
        const nodes    = (snapshot.nodes || []).some((n) => n.createdAt != null)
            ? snapshot.nodes : structuralOrder(snapshot.nodes || [], edges);
        const nodeMap  = new Map(nodes.map(n => [n.uid, n]));
        const events   = [];

        for (const node of nodes) {
            const t = node.createdAt ?? 0;
            events.push({ t, type: 'node:appear', payload: { node } });

            // Occurant lifecycle — only schedule if the field is present
            if (node.startedAt   != null) events.push({ t: node.startedAt,   type: 'node:update', payload: { uid: node.uid, status: NODE_STATUS.RUNNING } });
            if (node.completedAt != null) events.push({ t: node.completedAt, type: 'node:update', payload: { uid: node.uid, status: NODE_STATUS.COMPLETED } });
            if (node.erroredAt   != null) events.push({ t: node.erroredAt,   type: 'node:update', payload: { uid: node.uid, status: NODE_STATUS.ERRORED } });
            if (node.cancelledAt != null) events.push({ t: node.cancelledAt, type: 'node:update', payload: { uid: node.uid, status: NODE_STATUS.CANCELLED } });
        }

        for (const edge of edges) {
            // Edge appears after both its endpoints exist
            const srcT = nodeMap.get(edge.srcUid)?.createdAt    ?? 0;
            const tgtT = nodeMap.get(edge.targetUid)?.createdAt ?? 0;
            const t    = edge.createdAt ?? Math.max(srcT, tgtT);
            events.push({ t, type: 'edge:appear', payload: { edge } });
        }

        // Custom events — any type, slotted in by t.
        // actorId (if present) is merged into payload so subscribers receive it directly.
        for (const ev of (snapshot.events || [])) {
            const payload = ev.actorId != null
                ? { actorId: ev.actorId, ...(ev.payload ?? {}) }
                : (ev.payload ?? {});
            events.push({ t: ev.t ?? 0, type: ev.type, payload });
        }

        // Sort by timestamp; same-t events keep insertion order (nodes → edges → custom)
        return events.sort((a, b) => a.t - b.t);
    }
}
