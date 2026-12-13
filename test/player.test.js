import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GraphPlayer } from '../index.js';

const seen = (p) => { const out = []; p.on('node:appear', ({ node }) => out.push(node.uid)); p.on('edge:appear', ({ edge }) => out.push(edge.uid)); p.on('node:update', ({ uid, status }) => out.push(`${uid}:${status}`)); return out; };

test('no times: roots first, then children depth-first, edges once both ends are there', () => {
    const p = new GraphPlayer({ nodes: [{ uid: 'c' }, { uid: 'b' }, { uid: 'a' }], edges: [{ uid: 'ab', srcUid: 'a', targetUid: 'b' }, { uid: 'bc', srcUid: 'b', targetUid: 'c' }] });
    const out = seen(p); p.seekToProgress(1);
    assert.deepEqual(out, ['a', 'b', 'ab', 'c', 'bc']);
});

test('times: by createdAt, statuses at theirs; progress seeks by events; appeared counts nodes', () => {
    const p = new GraphPlayer({ nodes: [{ uid: 'x', createdAt: 10 }, { uid: 'r', createdAt: 5, startedAt: 6, completedAt: 20 }], edges: [] });
    const out = seen(p); p.seekToProgress(0.5);
    assert.deepEqual(out, ['r', 'r:running']);
    assert.equal(p.appeared, 1); assert.equal(p.nodeCount, 2);
});

test('maxGap mode holds real gaps between minGap and maxGap, divided by speed', async () => {
    const p = new GraphPlayer({ nodes: [{ uid: 'a', createdAt: 0 }, { uid: 'b', createdAt: 1 }, { uid: 'c', createdAt: 100000 }], edges: [] }, { mode: 'maxGap', minGap: 30, maxGap: 60 });
    const at = []; const t0 = Date.now(); p.on('node:appear', () => at.push(Date.now() - t0));
    await new Promise((r) => { p.on('complete', r); p.play(); });
    assert.ok(at[1] >= 25 && at[1] < 55, `min ${at[1]}`); assert.ok(at[2] - at[1] >= 55 && at[2] - at[1] < 90, `max ${at[2] - at[1]}`);
});
