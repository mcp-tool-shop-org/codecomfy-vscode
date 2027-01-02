/**
 * Wave G37 remediation regressions:
 * - P2 [a78169c7]: class-aware preflight model folders, DualCLIPLoader numbered
 *   clip keys, multi-pack node->pack resolution, and defaultCheckpoint isolation
 *   for non-image presets.
 * - P2 [5d3d21c3]: targeted cancel (no global clearQueue), submitPrompt abort
 *   signal + post-submit cancel cleanup, and startup stale-run recovery.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';

import { preflightPreset, resolveModelFolder } from '../../src/engines/preflight';
import {
    ApiWorkflow,
    collectModelReferences,
    injectRequest,
} from '../../src/engines/workflowInjection';
import { ComfyServerEngine } from '../../src/engines/comfyServerEngine';
import { findKbPreset } from '../../src/profiles/registry';
import { recoverStaleRuns } from '../../src/router/jobRouter';
import { JobRequest, CODECOMFY_DIR, RUNS_DIR } from '../../src/types';

function makeRequest(kind: JobRequest['kind']): JobRequest {
    return {
        run_id: 'run_g37_test',
        kind,
        preset_id: 'test_preset',
        workspace_path: '/tmp/ws',
        created_at: new Date().toISOString(),
        inputs: {
            prompt: 'a test prompt',
            seed: 42,
        },
    };
}

describe('Wave G37: preflight & workflow injection fixes [a78169c7]', () => {
    it('maps CLIPVisionLoader.clip_name to clip_vision and ADE_LoadAnimateDiffModel.model_name to animatediff_models', () => {
        assert.strictEqual(resolveModelFolder('CLIPVisionLoader', 'clip_name'), 'clip_vision');
        assert.strictEqual(resolveModelFolder('CLIPLoader', 'clip_name'), 'text_encoders');
        assert.strictEqual(resolveModelFolder('ADE_LoadAnimateDiffModel', 'model_name'), 'animatediff_models');
        assert.strictEqual(resolveModelFolder('UpscaleModelLoader', 'model_name'), 'upscale_models');
        assert.strictEqual(resolveModelFolder('DualCLIPLoader', 'clip_name1'), 'text_encoders');
        assert.strictEqual(resolveModelFolder('DualCLIPLoader', 'clip_name2'), 'text_encoders');
    });

    it('collectModelReferences captures numbered clip_name1/clip_name2 keys on DualCLIPLoader', () => {
        const wf: ApiWorkflow = {
            '1': {
                class_type: 'DualCLIPLoader',
                inputs: {
                    clip_name1: 'qwen_2.5_vl_7b_fp8_scaled.safetensors',
                    clip_name2: 'byt5_small_glyphxl_fp16.safetensors',
                    type: 'hunyuan_video_15',
                },
            },
        };
        const refs = collectModelReferences(wf);
        assert.deepStrictEqual(
            refs.map((r) => `${r.input}:${r.value}`).sort(),
            [
                'clip_name1:qwen_2.5_vl_7b_fp8_scaled.safetensors',
                'clip_name2:byt5_small_glyphxl_fp16.safetensors',
            ],
        );
    });

    it('preflightPreset checks DualCLIPLoader encoders on video_hunyuan15_720p and uses class-aware folders on 3D & AnimateDiff presets', async () => {
        const hunyuan = findKbPreset('video_hunyuan15_720p')!;
        const foldersQueried: string[] = [];
        const hunyuanRes = await preflightPreset(hunyuan, {
            hasClass: async () => true,
            listModels: async (folder) => {
                foldersQueried.push(folder);
                return [];
            },
        });
        assert.strictEqual(hunyuanRes.ok, false);
        assert.ok(foldersQueried.includes('text_encoders'));
        assert.ok(hunyuanRes.missingModels.some((m) => m.input === 'clip_name1'));
        assert.ok(hunyuanRes.missingModels.some((m) => m.input === 'clip_name2'));

        const mesh = findKbPreset('3d_hunyuan3d_v2_detail')!;
        const meshFolders: string[] = [];
        await preflightPreset(mesh, {
            hasClass: async () => true,
            listModels: async (folder) => {
                meshFolders.push(folder);
                return ['clip_vision_g.safetensors', 'hunyuan3d-dit-v2_fp16.safetensors'];
            },
        });
        assert.ok(meshFolders.includes('clip_vision'));
        assert.ok(!meshFolders.includes('text_encoders'));

        const videoStd = findKbPreset('video_standard')!;
        const animFolders: string[] = [];
        await preflightPreset(videoStd, {
            hasClass: async () => true,
            listModels: async (folder) => {
                animFolders.push(folder);
                return ['v3_sd15_mm.ckpt', 'dreamshaper_8.safetensors'];
            },
        });
        assert.ok(animFolders.includes('animatediff_models'));
        assert.ok(!animFolders.includes('upscale_models'));
    });

    it('resolves exact pack for missing nodes on multi-pack presets', async () => {
        const videoStd = findKbPreset('video_standard')!;
        const res = await preflightPreset(videoStd, {
            hasClass: async (cls) => cls !== 'VHS_VideoCombine',
            listModels: async () => ['v3_sd15_mm.ckpt', 'dreamshaper_8.safetensors'],
        });
        assert.strictEqual(res.ok, false);
        assert.strictEqual(res.missingNodes.length, 1);
        assert.strictEqual(res.missingNodes[0].classType, 'VHS_VideoCombine');
        assert.strictEqual(res.missingNodes[0].pack, 'comfyui-videohelpersuite');
    });

    it('does not overwrite CheckpointLoaderSimple on audio or video presets with defaultCheckpoint', () => {
        const audioWf: ApiWorkflow = {
            '1': {
                class_type: 'CheckpointLoaderSimple',
                inputs: { ckpt_name: 'ace_step_1.5_turbo_aio.safetensors' },
            },
            '2': {
                class_type: 'EmptyAceStepLatentAudio',
                inputs: { seconds: 10 },
            },
            '3': {
                class_type: 'KSampler',
                inputs: { model: ['1', 0], latent_image: ['2', 0], seed: 1, steps: 20, cfg: 5 },
            },
        };
        const audioReport = injectRequest(audioWf, makeRequest('audio'), {
            checkpoint: 'sd_xl_base_1.0.safetensors',
        });
        assert.strictEqual(audioWf['1'].inputs?.ckpt_name, 'ace_step_1.5_turbo_aio.safetensors');
        assert.ok(audioReport.warnings.some((w) => w.includes('only applies to image workflows')));

        const videoWf: ApiWorkflow = {
            '1': {
                class_type: 'CheckpointLoaderSimple',
                inputs: { ckpt_name: 'ltx-video-2b-v0.9.5.safetensors' },
            },
            '2': {
                class_type: 'EmptyLTXVLatentVideo',
                inputs: { width: 512, height: 512, length: 25 },
            },
            '3': {
                class_type: 'KSampler',
                inputs: { model: ['1', 0], latent_image: ['2', 0], seed: 1, steps: 20, cfg: 5 },
            },
        };
        const videoReport = injectRequest(videoWf, makeRequest('video'), {
            checkpoint: 'sd_xl_base_1.0.safetensors',
        });
        assert.strictEqual(videoWf['1'].inputs?.ckpt_name, 'ltx-video-2b-v0.9.5.safetensors');
        assert.ok(videoReport.warnings.some((w) => w.includes('only applies to image workflows')));
    });
});

describe('Wave G37: cancel isolation, submission abort, and stale-run recovery [5d3d21c3]', () => {
    let fetchStub: sinon.SinonStub;

    beforeEach(() => {
        fetchStub = sinon.stub(globalThis, 'fetch');
    });

    afterEach(() => {
        fetchStub.restore();
    });

    it('aborts in-flight submitPrompt when cancel() is triggered during submission', async () => {
        let observedSignal: AbortSignal | undefined;
        fetchStub.callsFake((_url: unknown, init?: RequestInit) => {
            observedSignal = init?.signal ?? undefined;
            return new Promise((_resolve, reject) => {
                observedSignal?.addEventListener('abort', () => {
                    reject(new Error('aborted by cancel'));
                });
            });
        });

        const engine = new ComfyServerEngine('http://127.0.0.1:8188');
        const ctrl = new AbortController();
        (engine as unknown as { cancelController: AbortController }).cancelController = ctrl;
        const submit = (engine as unknown as {
            submitPrompt(w: Record<string, unknown>, c?: string): Promise<unknown>;
        }).submitPrompt.bind(engine);

        const promise = submit({ prompt: {} }, 'cid');
        await engine.cancel();
        await assert.rejects(promise, /aborted by cancel/);
        assert.strictEqual(observedSignal?.aborted, true);
    });

    it('recoverStaleRuns marks stale running/queued runs as failed without touching completed runs', () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codecomfy-g37-recover-'));
        try {
            const runsDir = path.join(tmp, CODECOMFY_DIR, RUNS_DIR);
            fs.mkdirSync(path.join(runsDir, 'run_stale_running'), { recursive: true });
            fs.mkdirSync(path.join(runsDir, 'run_stale_queued'), { recursive: true });
            fs.mkdirSync(path.join(runsDir, 'run_done'), { recursive: true });

            fs.writeFileSync(
                path.join(runsDir, 'run_stale_running', 'status.json'),
                JSON.stringify({ run_id: 'run_stale_running', status: 'running', started_at: '2027-01-01T00:00:00Z' }),
            );
            fs.writeFileSync(
                path.join(runsDir, 'run_stale_queued', 'status.json'),
                JSON.stringify({ run_id: 'run_stale_queued', status: 'queued' }),
            );
            fs.writeFileSync(
                path.join(runsDir, 'run_done', 'status.json'),
                JSON.stringify({ run_id: 'run_done', status: 'succeeded', ended_at: '2027-01-01T00:01:00Z' }),
            );

            const count = recoverStaleRuns(tmp);
            assert.strictEqual(count, 2);

            const s1 = JSON.parse(fs.readFileSync(path.join(runsDir, 'run_stale_running', 'status.json'), 'utf-8'));
            assert.strictEqual(s1.status, 'failed');
            assert.ok(s1.ended_at);
            assert.ok(String(s1.error).includes('Interrupted'));

            const s2 = JSON.parse(fs.readFileSync(path.join(runsDir, 'run_stale_queued', 'status.json'), 'utf-8'));
            assert.strictEqual(s2.status, 'failed');

            const s3 = JSON.parse(fs.readFileSync(path.join(runsDir, 'run_done', 'status.json'), 'utf-8'));
            assert.strictEqual(s3.status, 'succeeded');
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});
