/**
 * Wave G7 P2 remediation regression tests for codecomfy-vscode.
 *
 * Covers:
 * - [325e9ea9] FFmpeg timeout/abort & stderr cap; async non-spinning index rename retry
 * - [435bc512] WebSocket fallback remaining-budget cap; download & sleep cancellation
 * - [275a09e8] Bounded concurrent artifact & frame downloads preserving deterministic order
 * - [83698777] & [92c6e0f0] Preflight transient error -> skip (not missing node) + TTL cache
 * - [0b73f77e] Async non-blocking run pruning (pruneRunsAsync)
 * - [00f4d560] Unified preset lookup across PresetRegistry and 27 vendored KB profiles + multi-kind history
 * - [863b8b74] TreeView & status bar accessibility metadata + context menu alignment
 * - [db62260b], [69bcdf87], [ce103e0d], [d5852123], [fd7824db] CI/VSIX/site/a11y/coverage contracts.
 */

import * as assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import type * as child_process from 'child_process';
import * as vscode from 'vscode';

import { assembleVideo, findFfmpeg } from '../../src/engines/ffmpeg';
import { preflightPreset } from '../../src/engines/preflight';
import { ComfyEventStream } from '../../src/engines/comfyEvents';
import { ComfyServerEngine, clearPreflightCache } from '../../src/engines/comfyServerEngine';
import { createNullLogger } from '../../src/logging/logger';
import { pruneRunsAsync, createEmptyIndex } from '../../src/pruning/pruner';
import { JobRouter } from '../../src/router/jobRouter';
import { RunHistoryProvider } from '../../src/runHistoryProvider';
import { resolvePresetById } from '../../src/extension';
import { allKbPresets } from '../../src/profiles/registry';
import { CODECOMFY_DIR, INDEX_FILENAME, INDEX_SCHEMA_VERSION, OUTPUTS_DIR, RUNS_DIR } from '../../src/types';
import { makeTempDir, cleanupTempPaths, patchModule, stubFetch } from '../helpers';

const ROOT = path.resolve(__dirname, '..', '..', '..');

after(() => {
    cleanupTempPaths();
});

describe('Wave G7 P2 remediation', () => {
    describe('FFmpeg timeout, abort, and stderr capping ([325e9ea9])', () => {
        let patches: Array<{ restore: () => void }> = [];

        afterEach(() => {
            for (let i = patches.length - 1; i >= 0; i--) {
                patches[i].restore();
            }
            patches = [];
        });

        it('terminates a hung FFmpeg process when timeoutMs expires', async () => {
            const framesDir = makeTempDir('codecomfy-ff-to-');
            fs.writeFileSync(path.join(framesDir, 'a.png'), 'x');
            const outDir = makeTempDir('codecomfy-ff-out-');
            const outputPath = path.join(outDir, 'v.mp4');

            const kills: Array<string | undefined> = [];
            const spawnFn = (() => {
                const proc = new EventEmitter() as EventEmitter & {
                    stderr: EventEmitter;
                    kill: (sig?: string) => void;
                };
                proc.stderr = new EventEmitter();
                proc.kill = (sig?: string) => {
                    kills.push(sig);
                };
                return proc;
            }) as unknown as typeof child_process.spawn;

            patches.push(patchModule<typeof import('child_process')>('child_process', 'spawn', spawnFn));

            const result = await assembleVideo({
                ffmpegPath: '/fake/ffmpeg',
                framesDir,
                outputPath,
                fps: 24,
                timeoutMs: 30,
            });
            assert.strictEqual(result.success, false);
            assert.match(result.error ?? '', /timed out/i);
            assert.ok(kills.includes('SIGTERM'));
        });

        it('cancels FFmpeg immediately when AbortSignal fires', async () => {
            const framesDir = makeTempDir('codecomfy-ff-ab-');
            fs.writeFileSync(path.join(framesDir, 'a.png'), 'x');
            const outDir = makeTempDir('codecomfy-ff-out2-');
            const outputPath = path.join(outDir, 'v.mp4');

            const controller = new AbortController();
            const kills: Array<string | undefined> = [];
            const spawnFn = (() => {
                const proc = new EventEmitter() as EventEmitter & {
                    stderr: EventEmitter;
                    kill: (sig?: string) => void;
                };
                proc.stderr = new EventEmitter();
                proc.kill = (sig?: string) => {
                    kills.push(sig);
                };
                setTimeout(() => controller.abort(), 15);
                return proc;
            }) as unknown as typeof child_process.spawn;

            patches.push(patchModule<typeof import('child_process')>('child_process', 'spawn', spawnFn));

            const result = await assembleVideo({
                ffmpegPath: '/fake/ffmpeg',
                framesDir,
                outputPath,
                fps: 24,
                signal: controller.signal,
            });
            assert.strictEqual(result.success, false);
            assert.match(result.error ?? '', /canceled/i);
            assert.ok(kills.includes('SIGTERM'));
        });

        it('short-circuits before spawning when AbortSignal is already aborted', async () => {
            const controller = new AbortController();
            controller.abort();
            const result = await assembleVideo({
                ffmpegPath: '/fake/ffmpeg',
                framesDir: '/nonexistent',
                outputPath: '/tmp/v.mp4',
                fps: 24,
                signal: controller.signal,
            });
            assert.strictEqual(result.success, false);
            assert.match(result.error ?? '', /canceled/i);
        });

        it('caps retained FFmpeg stderr to 32 KB on verbose failing runs', async () => {
            const framesDir = makeTempDir('codecomfy-ff-stderr-');
            fs.writeFileSync(path.join(framesDir, 'a.png'), 'x');
            const outDir = makeTempDir('codecomfy-ff-out3-');
            const outputPath = path.join(outDir, 'v.mp4');

            const spawnFn = (() => {
                const proc = new EventEmitter() as EventEmitter & {
                    stderr: EventEmitter;
                    kill: (sig?: string) => void;
                };
                proc.stderr = new EventEmitter();
                proc.kill = () => {};
                setTimeout(() => {
                    proc.stderr.emit('data', Buffer.from('A'.repeat(40_000) + '\nfinal-err-line\n'));
                    proc.emit('close', 1);
                }, 5);
                return proc;
            }) as unknown as typeof child_process.spawn;

            patches.push(patchModule<typeof import('child_process')>('child_process', 'spawn', spawnFn));

            const result = await assembleVideo({
                ffmpegPath: '/fake/ffmpeg',
                framesDir,
                outputPath,
                fps: 24,
            });
            assert.strictEqual(result.success, false);
            assert.match(result.error ?? '', /final-err-line/);
            assert.ok((result.error?.length ?? 0) < 35_000);
        });

        it('retries atomic index rename asynchronously without blocking event loop', async () => {
            const ws = makeTempDir('codecomfy-rename-async-');
            const tempPath = path.join(ws, 'index.json.tmp');
            const finalPath = path.join(ws, 'index.json');
            fs.writeFileSync(tempPath, '{}');

            let attempts = 0;
            const origRename = fs.renameSync;
            const renameStub = ((oldP: fs.PathLike, newP: fs.PathLike) => {
                if (String(oldP) === tempPath) {
                    attempts++;
                    if (attempts === 1) {
                        const err = new Error('EBUSY') as NodeJS.ErrnoException;
                        err.code = 'EBUSY';
                        throw err;
                    }
                }
                return origRename(oldP, newP);
            }) as typeof fs.renameSync;
            patches.push(patchModule<typeof import('fs')>('fs', 'renameSync', renameStub));

            const router = new JobRouter(ws, new ComfyServerEngine('http://127.0.0.1:9919'));
            await (router as unknown as {
                atomicRenameWithRetry: (a: string, b: string, c: string, d: string) => Promise<void>;
            }).atomicRenameWithRetry(tempPath, finalPath, 'run_1', '.codecomfy/runs');
            assert.strictEqual(attempts, 2);
            assert.ok(fs.existsSync(finalPath));
        });

        it('does not cache failed FFmpeg version probes across findFfmpeg calls ([92c6e0f0])', async () => {
            const dir = makeTempDir('codecomfy-ff-probe-');
            const fakeBin = path.join(dir, 'ffmpeg-fake-bin');
            fs.writeFileSync(fakeBin, '');

            let probeCalls = 0;
            const spawnFn = (() => {
                probeCalls++;
                const proc = new EventEmitter() as EventEmitter & {
                    stdout: EventEmitter;
                    stderr: EventEmitter;
                    kill: (sig?: string) => void;
                };
                proc.stdout = new EventEmitter();
                proc.stderr = new EventEmitter();
                proc.kill = () => {};
                setTimeout(() => {
                    if (probeCalls === 1) {
                        proc.emit('close', 1); // first probe fails -> must NOT cache null
                    } else {
                        proc.stdout.emit('data', Buffer.from('ffmpeg version 6.1.1 Copyright\n'));
                        proc.emit('close', 0);
                    }
                }, 5);
                return proc;
            }) as unknown as typeof child_process.spawn;
            patches.push(patchModule<typeof import('child_process')>('child_process', 'spawn', spawnFn));

            const logger = createNullLogger('test');
            assert.strictEqual(await findFfmpeg(fakeBin, logger), fakeBin);
            assert.strictEqual(await findFfmpeg(fakeBin, logger), fakeBin);
            // Third call hits positive cache (no 3rd spawn)
            assert.strictEqual(await findFfmpeg(fakeBin, logger), fakeBin);
            assert.strictEqual(probeCalls, 2);
        });
    });

    describe('Preflight transient errors & TTL cache ([83698777], [92c6e0f0])', () => {
        beforeEach(() => {
            clearPreflightCache();
        });

        it('returns null (not false) from hasClass on HTTP 503 or network error and does not cache null', async () => {
            let calls = 0;
            const fetchStub = stubFetch(async () => {
                calls++;
                if (calls === 1) {
                    return { ok: false, status: 503, json: async () => ({}) } as unknown as Response;
                }
                if (calls === 2) {
                    throw new Error('ECONNRESET');
                }
                return { ok: true, status: 200, json: async () => ({ KSampler: {} }) } as unknown as Response;
            });

            try {
                const engine = new ComfyServerEngine('http://127.0.0.1:9911');
                assert.strictEqual(await engine.hasClass('KSampler'), null);
                assert.strictEqual(await engine.hasClass('KSampler'), null);
                // Recovery succeeds because transient nulls were not cached
                assert.strictEqual(await engine.hasClass('KSampler'), true);
                // Subsequent call hits cache (no 4th fetch)
                assert.strictEqual(await engine.hasClass('KSampler'), true);
                assert.strictEqual(calls, 3);
            } finally {
                fetchStub.restore();
            }
        });

        it('returns false and caches confirmed 404 missing nodes, and skips nulls in preflightPreset', async () => {
            let calls = 0;
            const fetchStub = stubFetch(async () => {
                calls++;
                return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
            });

            try {
                const engine = new ComfyServerEngine('http://127.0.0.1:9912');
                assert.strictEqual(await engine.hasClass('MissingNode'), false);
                assert.strictEqual(await engine.hasClass('MissingNode'), false);
                assert.strictEqual(calls, 1);
            } finally {
                fetchStub.restore();
            }

            const preset = {
                id: 'p',
                name: 'P',
                profile: 'image' as const,
                kind: 'image' as const,
                placeholders: [],
                history_output_keys: ['images'],
                requires: { class_types: ['KSampler', 'TransientNode'], packs: ['pack-a'], models: [] },
                workflow: {},
            };
            const res = await preflightPreset(preset, {
                hasClass: async (c) => (c === 'KSampler' ? true : null),
                listModels: async () => [],
            });
            assert.strictEqual(res.ok, true, 'transient node check failure must skip, not mark missing');
            assert.strictEqual(res.missingNodes.length, 0);
            assert.strictEqual(res.skipped.length, 1);
            assert.match(res.skipped[0], /TransientNode/);
        });

        it('caches successful listModels responses per serverUrl and folder', async () => {
            let calls = 0;
            const fetchStub = stubFetch(async () => {
                calls++;
                return {
                    ok: true,
                    status: 200,
                    json: async () => ['model_a.safetensors'],
                } as unknown as Response;
            });
            try {
                const engine = new ComfyServerEngine('http://127.0.0.1:9913');
                const a = await engine.listModels('checkpoints');
                const b = await engine.listModels('checkpoints');
                assert.deepStrictEqual(a, ['model_a.safetensors']);
                assert.deepStrictEqual(b, ['model_a.safetensors']);
                assert.strictEqual(calls, 1);
            } finally {
                fetchStub.restore();
            }
        });

        it('handles empty {} object_info as false and does not cache listModels failures', async () => {
            let listCalls = 0;
            const fetchStub = stubFetch(async (url) => {
                const urlStr = String(url);
                if (urlStr.includes('/object_info/')) {
                    return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
                }
                listCalls++;
                if (listCalls === 1) {
                    return { ok: false, status: 500, json: async () => ({}) } as unknown as Response;
                }
                if (listCalls === 2) {
                    return { ok: true, status: 200, json: async () => ({ not: 'array' }) } as unknown as Response;
                }
                throw new Error('ECONNREFUSED');
            });
            try {
                const engine = new ComfyServerEngine('http://127.0.0.1:9916');
                assert.strictEqual(await engine.hasClass('EmptySchemaNode'), false);
                assert.strictEqual(await engine.listModels('loras'), null);
                assert.strictEqual(await engine.listModels('loras'), null);
                assert.strictEqual(await engine.listModels('loras'), null);
                assert.strictEqual(listCalls, 3);
            } finally {
                fetchStub.restore();
            }
        });
    });

    describe('Concurrent downloads & cancellation ([275a09e8], [435bc512])', () => {
        it('downloads multiple frames concurrently up to bounded limit while preserving sorted order', async () => {
            const ws = makeTempDir('codecomfy-conc-');
            const engine = new ComfyServerEngine('http://127.0.0.1:9914');
            let inFlight = 0;
            let maxInFlight = 0;

            (engine as unknown as {
                downloadToFile: (name: string) => Promise<number | null>;
            }).downloadToFile = async (name: string) => {
                inFlight++;
                maxInFlight = Math.max(maxInFlight, inFlight);
                // Invert latency so later frames finish first — order must still stay sorted.
                const delay = name.endsWith('0.png') ? 35 : 5;
                await new Promise((r) => setTimeout(r, delay));
                inFlight--;
                return 100;
            };

            const history = {
                status: { status_str: 'success', completed: true },
                outputs: {
                    '9': {
                        images: Array.from({ length: 6 }, (_, i) => ({
                            filename: `frame_${i}.png`,
                            subfolder: '',
                            type: 'output',
                        })),
                    },
                },
            };

            const artifacts = await (engine as unknown as {
                collectFrames: (h: unknown, r: unknown) => Promise<Array<{ path: string }>>;
            }).collectFrames(history, {
                kind: 'video',
                preset_id: 'hq-video',
                inputs: { prompt: 'x' },
                run_id: 'r_conc',
                workspace_path: ws,
                created_at: new Date().toISOString(),
            });

            assert.ok(maxInFlight >= 2 && maxInFlight <= 4, `expected bounded concurrency 2..4, got ${maxInFlight}`);
            assert.deepStrictEqual(
                artifacts.map((a) => path.basename(a.path)),
                ['frame_0.png', 'frame_1.png', 'frame_2.png', 'frame_3.png', 'frame_4.png', 'frame_5.png'],
            );
        });

        it('aborts sleep immediately when cancel() is invoked', async () => {
            const engine = new ComfyServerEngine('http://127.0.0.1:9915');
            (engine as unknown as { cancelController: AbortController }).cancelController = new AbortController();
            const start = Date.now();
            const sleepPromise = (engine as unknown as { sleep: (ms: number) => Promise<void> }).sleep(5000);
            setTimeout(() => { void engine.cancel(); }, 15);
            await sleepPromise;
            assert.ok(Date.now() - start < 1000, 'sleep should abort promptly on cancel');
        });

        it('stops collectFiles/collectFrames and downloadToFile promptly when canceled', async () => {
            const ws = makeTempDir('codecomfy-cancel-dl-');
            const engine = new ComfyServerEngine('http://127.0.0.1:9917');
            const ctrl = new AbortController();
            ctrl.abort();
            (engine as unknown as { cancelController: AbortController }).cancelController = ctrl;
            (engine as unknown as { canceled: boolean }).canceled = true;

            const dlRes = await (engine as unknown as {
                downloadToFile: (f: string, s: string, t: string, out: string) => Promise<number | null>;
            }).downloadToFile('a.png', '', 'output', path.join(ws, 'a.png'));
            assert.strictEqual(dlRes, null);

            const artifacts = await (engine as unknown as {
                collectFrames: (h: unknown, r: unknown) => Promise<Array<{ path: string }>>;
            }).collectFrames(
                {
                    status: { status_str: 'success', completed: true },
                    outputs: {
                        '1': { images: [{ filename: 'f0.png', subfolder: '', type: 'output' }] },
                    },
                },
                {
                    kind: 'video',
                    preset_id: 'hq-video',
                    inputs: { prompt: 'x' },
                    run_id: 'r_can',
                    workspace_path: ws,
                    created_at: new Date().toISOString(),
                },
            );
            assert.strictEqual(artifacts.length, 0);
        });

        it('does a single /history fetch when WebSocket fallback exhausts remainingMs', async () => {
            const ws = makeTempDir('codecomfy-ws-budget-');
            let historyCalls = 0;
            let clockOffset = 0;
            const origNow = Date.now;
            const origConnect = ComfyEventStream.prototype.connect;
            const origWait = ComfyEventStream.prototype.waitForTerminal;
            const origClose = ComfyEventStream.prototype.close;

            Date.now = () => origNow() + clockOffset;
            ComfyEventStream.prototype.connect = async () => true;
            ComfyEventStream.prototype.waitForTerminal = async () => {
                clockOffset += 305_000;
                return { reason: 'unavailable' };
            };
            ComfyEventStream.prototype.close = () => {};

            const fetchStub = stubFetch(async (url) => {
                const urlStr = String(url);
                if (urlStr.endsWith('/system_stats')) {
                    return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
                }
                if (urlStr.endsWith('/prompt')) {
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({ prompt_id: 'p_budget', number: 1, node_errors: {} }),
                    } as unknown as Response;
                }
                if (urlStr.includes('/history/p_budget')) {
                    historyCalls++;
                    return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
                }
                return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
            });
            try {
                const engine = new ComfyServerEngine('http://127.0.0.1:9918');
                const res = await engine.generate(
                    {
                        kind: 'image',
                        preset_id: 'hq-image',
                        inputs: { prompt: 'test' },
                        run_id: 'r_budget',
                        workspace_path: ws,
                        created_at: new Date().toISOString(),
                    },
                    {
                        id: 'hq-image',
                        name: 'HQ Image',
                        kind: 'image',
                        defaults: {},
                        workflow: {
                            '1': { class_type: 'CLIPTextEncode', inputs: { text: '' } },
                        },
                    },
                );
                assert.strictEqual(res.success, false);
                assert.match(res.error ?? '', /timed out|failed/i);
                assert.strictEqual(historyCalls, 1, 'should check /history once instead of full polling loop');
            } finally {
                Date.now = origNow;
                ComfyEventStream.prototype.connect = origConnect;
                ComfyEventStream.prototype.waitForTerminal = origWait;
                ComfyEventStream.prototype.close = origClose;
                fetchStub.restore();
            }
        });
    });

    describe('Async run pruning ([0b73f77e])', () => {
        it('prunes old runs and index entries asynchronously without blocking', async () => {
            const ws = makeTempDir('codecomfy-async-prune-');
            const now = new Date('2026-06-01T00:00:00Z');
            const oldDate = new Date(now.getTime() - 60 * 86_400_000);

            for (const [id, dt] of [['old_a', oldDate], ['old_b', oldDate], ['fresh_c', now]] as const) {
                const runDir = path.join(ws, CODECOMFY_DIR, RUNS_DIR, id);
                fs.mkdirSync(runDir, { recursive: true });
                fs.writeFileSync(
                    path.join(runDir, 'request.json'),
                    JSON.stringify({ run_id: id, created_at: dt.toISOString() }),
                );
                fs.writeFileSync(path.join(runDir, 'art.png'), 'pngdata');
            }

            const outDir = path.join(ws, CODECOMFY_DIR, OUTPUTS_DIR);
            fs.mkdirSync(outDir, { recursive: true });
            const idx = createEmptyIndex('k');
            for (const id of ['old_a', 'old_b', 'fresh_c']) {
                idx.items.push({
                    id: `${id}_0`,
                    type: 'image',
                    path: `.codecomfy/outputs/${id}.png`,
                    created_at: now.toISOString(),
                    run_id: id,
                });
            }
            fs.writeFileSync(path.join(outDir, INDEX_FILENAME), JSON.stringify(idx));

            const result = await pruneRunsAsync(ws, { maxRuns: 1, maxAgeDays: 30, now });
            assert.strictEqual(result.prunedRuns, 2);
            assert.strictEqual(result.prunedIndexEntries, 2);
            assert.strictEqual(result.errors.length, 0);
            assert.ok(fs.existsSync(path.join(ws, CODECOMFY_DIR, RUNS_DIR, 'fresh_c')));
            assert.ok(!fs.existsSync(path.join(ws, CODECOMFY_DIR, RUNS_DIR, 'old_a')));
        });

        it('handles missing runs dir, within-retention no-op, nested subdirs, missing/corrupt index, and rm errors', async () => {
            const emptyWs = makeTempDir('codecomfy-async-empty-');
            const emptyRes = await pruneRunsAsync(emptyWs);
            assert.strictEqual(emptyRes.prunedRuns, 0);

            const ws = makeTempDir('codecomfy-async-edge-');
            const now = new Date('2026-06-01T00:00:00Z');
            const oldDate = new Date(now.getTime() - 90 * 86_400_000);

            // Fresh run within retention -> no-op
            const freshDir = path.join(ws, CODECOMFY_DIR, RUNS_DIR, 'r_fresh');
            fs.mkdirSync(freshDir, { recursive: true });
            fs.writeFileSync(path.join(freshDir, 'request.json'), JSON.stringify({ created_at: now.toISOString() }));
            const noopRes = await pruneRunsAsync(ws, { maxRuns: 5, maxAgeDays: 30, now });
            assert.strictEqual(noopRes.prunedRuns, 0);

            // Old run with nested subdir and no request.json (mtime fallback) + missing index.json (ENOENT)
            const noReqDir = path.join(ws, CODECOMFY_DIR, RUNS_DIR, 'r_noreq');
            const framesSub = path.join(noReqDir, 'frames');
            fs.mkdirSync(framesSub, { recursive: true });
            fs.writeFileSync(path.join(framesSub, 'f0.png'), 'bytes');
            fs.utimesSync(noReqDir, oldDate, oldDate);

            const resNoIdx = await pruneRunsAsync(ws, { maxRuns: 1, maxAgeDays: 30, now });
            assert.strictEqual(resNoIdx.prunedRuns, 1);
            assert.strictEqual(resNoIdx.prunedIndexEntries, 0);
            assert.strictEqual(resNoIdx.errors.length, 0);

            // Corrupt index.json surfaces error without throwing
            const old2 = path.join(ws, CODECOMFY_DIR, RUNS_DIR, 'r_old2');
            fs.mkdirSync(old2, { recursive: true });
            fs.writeFileSync(path.join(old2, 'request.json'), JSON.stringify({ created_at: oldDate.toISOString() }));
            const outDir = path.join(ws, CODECOMFY_DIR, OUTPUTS_DIR);
            fs.mkdirSync(outDir, { recursive: true });
            fs.writeFileSync(path.join(outDir, INDEX_FILENAME), '{corrupt-json');

            const resBadIdx = await pruneRunsAsync(ws, { maxRuns: 1, maxAgeDays: 30, now });
            assert.strictEqual(resBadIdx.prunedRuns, 1);
            assert.strictEqual(resBadIdx.errors.length, 1);
            assert.match(resBadIdx.errors[0], /Failed to prune index/);

            // Valid JSON without items array reports structured error without throwing
            const old3 = path.join(ws, CODECOMFY_DIR, RUNS_DIR, 'r_old3');
            fs.mkdirSync(old3, { recursive: true });
            fs.writeFileSync(path.join(old3, 'request.json'), JSON.stringify({ created_at: oldDate.toISOString() }));
            fs.writeFileSync(path.join(outDir, INDEX_FILENAME), '{}');

            const resNoItems = await pruneRunsAsync(ws, { maxRuns: 1, maxAgeDays: 30, now });
            assert.strictEqual(resNoItems.prunedRuns, 1);
            assert.strictEqual(resNoItems.prunedIndexEntries, 0);
            assert.strictEqual(resNoItems.errors.length, 1);
            assert.match(resNoItems.errors[0], /missing items array/);
        });

        it('retries transient EBUSY on async index rename and cleans up temp file on permanent failure ([00f4d560])', async () => {
            const ws = makeTempDir('codecomfy-async-retry-');
            const now = new Date('2026-06-01T00:00:00Z');
            const oldDate = new Date(now.getTime() - 90 * 86_400_000);
            const outDir = path.join(ws, CODECOMFY_DIR, OUTPUTS_DIR);
            fs.mkdirSync(outDir, { recursive: true });

            const seedRun = (id: string, dt: Date) => {
                const runDir = path.join(ws, CODECOMFY_DIR, RUNS_DIR, id);
                fs.mkdirSync(runDir, { recursive: true });
                fs.writeFileSync(path.join(runDir, 'request.json'), JSON.stringify({ run_id: id, created_at: dt.toISOString() }));
            };

            // Case 1: transient EBUSY once -> retry succeeds, no temp leftover
            seedRun('keep_r', now);
            seedRun('old_retry', oldDate);
            const idx = createEmptyIndex('k');
            idx.items.push(
                { id: 'old_retry_0', type: 'image', path: 'o.png', created_at: oldDate.toISOString(), run_id: 'old_retry' },
                { id: 'keep_r_0', type: 'image', path: 'k.png', created_at: now.toISOString(), run_id: 'keep_r' },
            );
            fs.writeFileSync(path.join(outDir, INDEX_FILENAME), JSON.stringify(idx));

            const origRename = fs.promises.rename;
            let attempts = 0;
            fs.promises.rename = async (oldP: fs.PathLike, newP: fs.PathLike) => {
                if (String(oldP).includes('.tmp.')) {
                    attempts++;
                    if (attempts === 1) {
                        const err = new Error('EBUSY') as NodeJS.ErrnoException;
                        err.code = 'EBUSY';
                        throw err;
                    }
                }
                return origRename(oldP, newP);
            };
            try {
                const okRes = await pruneRunsAsync(ws, { maxRuns: 1, maxAgeDays: 30, now });
                assert.strictEqual(attempts, 2);
                assert.strictEqual(okRes.prunedRuns, 1);
                assert.strictEqual(okRes.prunedIndexEntries, 1);
                assert.strictEqual(okRes.errors.length, 0);
                assert.deepStrictEqual(fs.readdirSync(outDir).filter((f) => f.includes('.tmp.')), []);
            } finally {
                fs.promises.rename = origRename;
            }

            // Case 2: permanent EXDEV -> no wasted retries, temp file removed, error surfaced
            seedRun('old_perm', oldDate);
            const idx2 = createEmptyIndex('k');
            idx2.items.push(
                { id: 'old_perm_0', type: 'image', path: 'p.png', created_at: oldDate.toISOString(), run_id: 'old_perm' },
                { id: 'keep_r_0', type: 'image', path: 'k.png', created_at: now.toISOString(), run_id: 'keep_r' },
            );
            fs.writeFileSync(path.join(outDir, INDEX_FILENAME), JSON.stringify(idx2));

            let permAttempts = 0;
            fs.promises.rename = async (oldP: fs.PathLike, newP: fs.PathLike) => {
                if (String(oldP).includes('.tmp.')) {
                    permAttempts++;
                    const err = new Error('EXDEV') as NodeJS.ErrnoException;
                    err.code = 'EXDEV';
                    throw err;
                }
                return origRename(oldP, newP);
            };
            try {
                const failRes = await pruneRunsAsync(ws, { maxRuns: 1, maxAgeDays: 30, now });
                assert.strictEqual(permAttempts, 1, 'non-transient error should not retry');
                assert.strictEqual(failRes.prunedRuns, 1);
                assert.strictEqual(failRes.prunedIndexEntries, 0);
                assert.strictEqual(failRes.errors.length, 1);
                assert.match(failRes.errors[0], /EXDEV/);
                assert.deepStrictEqual(fs.readdirSync(outDir).filter((f) => f.includes('.tmp.')), []);
            } finally {
                fs.promises.rename = origRename;
            }
        });
    });

    describe('Unified preset lookup & TreeView/StatusBar accessibility ([00f4d560], [863b8b74])', () => {
        it('resolves both bundled HQ presets and vendored KB profile presets by ID', () => {
            assert.ok(resolvePresetById('hq-image'), 'should resolve bundled hq-image');
            const sampleKb = allKbPresets()[0];
            const resolved = resolvePresetById(sampleKb.id);
            assert.ok(resolved, `should resolve KB profile preset ${sampleKb.id}`);
            assert.strictEqual(resolved!.id, sampleKb.id);
            assert.strictEqual(resolvePresetById('does-not-exist-xyz'), undefined);
        });

        it('populates accessibilityInformation and multi-kind icons on RunHistoryProvider items', () => {
            const ws = makeTempDir('codecomfy-a11y-tree-');
            const outDir = path.join(ws, CODECOMFY_DIR, OUTPUTS_DIR);
            fs.mkdirSync(outDir, { recursive: true });
            fs.writeFileSync(
                path.join(outDir, INDEX_FILENAME),
                JSON.stringify({
                    schema_version: INDEX_SCHEMA_VERSION,
                    workspace_key: '0'.repeat(16),
                    items: [
                        { id: '0', type: 'image', path: 'i.png', created_at: '2026-04-29T00:00:00Z', run_id: 'r_img' },
                        { id: '0b', type: 'video', path: 'v.mp4', created_at: '2026-04-30T00:00:00Z', run_id: 'r_vid' },
                        { id: '1', type: 'audio', path: 'a.flac', created_at: '2026-05-01T00:00:00Z', run_id: 'r_audio' },
                        { id: '2', type: 'model3d', path: 'm.glb', created_at: '2026-05-02T00:00:00Z', run_id: 'r_3d' },
                        { id: '3', type: 'text', path: 't.txt', created_at: '2026-05-03T00:00:00Z', run_id: 'r_text' },
                    ],
                }),
            );

            const provider = new RunHistoryProvider(ws);
            try {
                const children = provider.getChildren();
                assert.strictEqual(children.length, 5);
                const byId = new Map(children.map((c) => [c.runId, c]));
                assert.strictEqual(byId.get('r_img')?.kind, 'image');
                assert.strictEqual(byId.get('r_vid')?.kind, 'video');
                assert.strictEqual(byId.get('r_audio')?.kind, 'audio');
                assert.strictEqual(byId.get('r_3d')?.kind, 'model3d');
                assert.strictEqual(byId.get('r_text')?.kind, 'text');

                for (const id of ['r_img', 'r_vid', 'r_audio', 'r_3d', 'r_text']) {
                    const treeItem = provider.getTreeItem(byId.get(id)!);
                    assert.ok(treeItem.accessibilityInformation?.label.includes(id));
                    assert.strictEqual(treeItem.accessibilityInformation?.role, 'listitem');
                }
                const fallbackItem = provider.getTreeItem({
                    runId: 'r_unknown',
                    label: 'r_unknown',
                    description: 'other',
                });
                assert.ok(fallbackItem.accessibilityInformation?.label.includes('r_unknown'));
            } finally {
                provider.dispose();
            }

            // Empty placeholder also sets accessibilityInformation
            const emptyWs = makeTempDir('codecomfy-a11y-empty-');
            const emptyProvider = new RunHistoryProvider(emptyWs);
            try {
                const [empty] = emptyProvider.getChildren();
                const emptyItem = emptyProvider.getTreeItem(empty);
                assert.ok(emptyItem.accessibilityInformation?.label);
                assert.strictEqual(emptyItem.accessibilityInformation?.role, 'listitem');
            } finally {
                emptyProvider.dispose();
            }
        });

        it('sets statusBarItem name, command, tooltip, and accessibilityInformation on activate()', () => {
            const hooks = vscode as unknown as {
                workspace: { _reset: () => void };
                window: { _resetMessages: () => void; _resetTreeViews: () => void; lastStatusBarItem: any };
                commands: { _reset: () => void };
                _makeExtensionContext: () => vscode.ExtensionContext;
            };
            hooks.workspace._reset();
            hooks.window._resetMessages();
            hooks.window._resetTreeViews();
            hooks.commands._reset();

            const extPath = require.resolve('../../src/extension');
            delete require.cache[extPath];
            const ext = require('../../src/extension') as { activate: (c: vscode.ExtensionContext) => void };
            ext.activate(hooks._makeExtensionContext());

            const sb = hooks.window.lastStatusBarItem;
            assert.ok(sb, 'statusBarItem should be created');
            assert.strictEqual(sb.name, 'CodeComfy Status');
            assert.strictEqual(sb.command, 'codecomfy.openOutputChannel');
            assert.ok(typeof sb.tooltip === 'string' && sb.tooltip.length > 0);
            assert.strictEqual(sb.accessibilityInformation?.role, 'status');
            assert.match(sb.accessibilityInformation?.label ?? '', /CodeComfy: Idle/i);
        });
    });

    describe('CI, VSIX packaging, Node 22, coverage & Starlight a11y contracts', () => {
        it('enforces Node 22, blocking coverage, VSIX verification, PR site validation, and a11y overrides', () => {
            const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
            assert.strictEqual(pkg.private, true, 'root package.json must set private: true to prevent accidental npm publish');
            assert.strictEqual(
                pkg.contributes.menus['view/item/context'][0].when,
                'view == codecomfy.runHistory && viewItem == codecomfy.runHistory.run',
            );

            const vscodeignore = fs.readFileSync(path.join(ROOT, '.vscodeignore'), 'utf8');
            for (const pattern of ['docs/**', 'scripts/**', 'README.*.md', 'CLAUDE.md', 'coverage/**', '!dist/**/*.js', 'dist/**/*.d.ts', 'dist/**/*.map']) {
                assert.ok(vscodeignore.includes(pattern), `.vscodeignore missing ${pattern}`);
            }
            assert.ok(
                !/^!dist\/\*\*$/m.test(vscodeignore),
                '.vscodeignore must not use broad !dist/** which re-includes .d.ts and .map files in vsce',
            );

            const ci = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
            assert.ok(ci.includes('permissions: {}'));
            assert.ok(!ci.includes("node-version: '20'"), 'EOL Node 20 must not be pinned in ci.yml');
            assert.ok(ci.includes('--check-coverage'));
            assert.ok(ci.includes('vsce ls --no-dependencies'));
            assert.ok(ci.includes('\\.d\\.ts$'), 'ci.yml VSIX check must reject .d.ts declarations');
            assert.ok(ci.includes('\\.map$'), 'ci.yml VSIX check must reject .map sourcemaps');
            assert.ok(ci.includes('site-changes:'));
            assert.ok(ci.includes('site-check:'));
            assert.ok(ci.includes('${BASE_SHA}...${HEAD_SHA}'));

            const pages = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'pages.yml'), 'utf8');
            assert.ok(pages.includes('cancel-in-progress: false'));
            assert.ok(pages.includes('permissions: {}'));
            assert.ok(pages.includes('npm audit --audit-level=moderate'));
            assert.ok(pages.includes('npm run check'));

            const astroCfg = fs.readFileSync(path.join(ROOT, 'site', 'astro.config.mjs'), 'utf8');
            assert.ok(astroCfg.includes("Search: './src/components/Search.astro'"));
            assert.ok(astroCfg.includes("MarkdownContent: './src/components/MarkdownContent.astro'"));
            assert.ok(fs.existsSync(path.join(ROOT, 'site', 'src', 'components', 'Search.astro')));
            assert.ok(fs.existsSync(path.join(ROOT, 'site', 'src', 'components', 'MarkdownContent.astro')));
            assert.ok(fs.existsSync(path.join(ROOT, 'site', 'src', 'env.d.ts')));

            const css = fs.readFileSync(path.join(ROOT, 'site', 'src', 'styles', 'starlight-custom.css'), 'utf8');
            assert.ok(css.includes(":root:not([data-theme='light'])"));
        });
    });
});
