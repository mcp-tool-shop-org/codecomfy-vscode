/**
 * Property-based fuzz tests powered by `fast-check`.
 *
 * Exercises untrusted boundary parsers, ComfyUI workflow graph analysis and
 * placeholder injection, HTTP/WebSocket response validators, filename
 * sanitisation, PNG metadata chunk parsing, and user-input / resource-limit
 * guards across arbitrary inputs (including Object.prototype key collisions).
 */

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import fc from "fast-check";

import {
    ComfyResponseError,
    FILE_OUTPUT_KEYS,
    sanitizeComfyFilename,
    validateHistoryEntry,
    validateHistoryResponse,
    validatePromptResponse,
} from "../../src/engines/comfyValidation";
import {
    ApiWorkflow,
    WorkflowNode,
    analyzeGraph,
    collectModelReferences,
    followLink,
    injectRequest,
    isNodeLink,
    snapToFrameGrid,
    substitutePlaceholders,
    toInt,
} from "../../src/engines/workflowInjection";
import {
    classifyArtifact,
    collectOutputs,
    explainEmptyOutputs,
    isFrameSequence,
} from "../../src/engines/retrieval";
import { preflightPreset } from "../../src/engines/preflight";
import { interpretMessage, toWebSocketUrl } from "../../src/engines/comfyEvents";
import { KbPreset, packInfo, requiredInputs } from "../../src/profiles/registry";
import {
    extractApiGraph,
    readPngTextChunks,
    readPngWorkflow,
} from "../../src/profiles/metadata";
import { validateComfyUrl } from "../../src/validation/url";
import {
    PROMPT_MAX_LENGTH,
    SEED_MAX,
    parseSeed,
    validatePrompt,
} from "../../src/validation/inputs";
import { validateExecutablePath } from "../../src/validation/paths";
import {
    MAX_DURATION_SECONDS,
    MAX_FPS,
    MAX_FRAME_COUNT,
    MIN_DURATION_SECONDS,
    MIN_FPS,
    validateVideoLimits,
} from "../../src/validation/video";
import { nextDelay } from "../../src/polling/backoff";
import { JobRequest } from "../../src/types";

const PROTO_KEYS = [
    "__proto__",
    "constructor",
    "toString",
    "valueOf",
    "hasOwnProperty",
    "isPrototypeOf",
    "propertyIsEnumerable",
];

const keyOrProtoArb = fc.oneof(
    fc.constantFrom(...PROTO_KEYS),
    fc.string({ minLength: 0, maxLength: 24 }),
);

const workflowNodeArb: fc.Arbitrary<WorkflowNode> = fc.record(
    {
        class_type: fc.oneof(
            fc.constantFrom(
                "KSampler",
                "SamplerCustomAdvanced",
                "CFGGuider",
                "BasicGuider",
                "CLIPTextEncode",
                "CheckpointLoaderSimple",
                "EmptyLatentImage",
                "Wan22ImageToVideoLatent",
                "CreateVideo",
                "SaveVideo",
                "SaveImage",
                ...PROTO_KEYS,
            ),
            fc.string({ maxLength: 24 }),
        ),
        inputs: fc.dictionary(
            fc.oneof(
                fc.constantFrom(
                    "positive",
                    "negative",
                    "conditioning",
                    "guider",
                    "latent_image",
                    "text",
                    "seed",
                    "noise_seed",
                    "steps",
                    "cfg",
                    "width",
                    "height",
                    "length",
                    "batch_size",
                    "fps",
                    "ckpt_name",
                    "unet_name",
                    "sampler_name",
                    ...PROTO_KEYS,
                ),
                fc.string({ maxLength: 20 }),
            ),
            fc.oneof(
                fc.string({ maxLength: 32 }),
                fc.double({ noNaN: true, noDefaultInfinity: true, min: -1e6, max: 1e6 }),
                fc.boolean(),
                fc.constant(null),
                fc.tuple(keyOrProtoArb, fc.integer({ min: 0, max: 4 })),
            ),
            { maxKeys: 8 },
        ),
        _meta: fc.record({ title: fc.string({ maxLength: 24 }) }, { requiredKeys: [] }),
    },
    { requiredKeys: [] },
);

const workflowArb: fc.Arbitrary<ApiWorkflow> = fc.dictionary(keyOrProtoArb, workflowNodeArb, {
    maxKeys: 8,
});

describe("property-based fuzzing (fast-check)", () => {
    describe("sanitizeComfyFilename", () => {
        it("never throws unexpected error types and enforces bare-leaf invariants", () => {
            fc.assert(
                fc.property(fc.anything(), (raw) => {
                    try {
                        const safe = sanitizeComfyFilename(raw);
                        assert.strictEqual(typeof safe, "string");
                        assert.ok(safe.trim().length > 0);
                        assert.ok(!safe.includes("\0"));
                        assert.ok(!safe.includes("/"));
                        assert.ok(!safe.includes("\\"));
                        assert.notStrictEqual(safe, ".");
                        assert.notStrictEqual(safe, "..");
                        assert.strictEqual(path.isAbsolute(safe), false);
                        assert.strictEqual(path.basename(safe), safe);
                    } catch (err) {
                        assert.ok(err instanceof ComfyResponseError);
                        assert.strictEqual(err.responseKind, "filename");
                    }
                }),
                { numRuns: 200 },
            );
        });

        it("always rejects inputs containing path separators or null bytes", () => {
            const unsafeArb = fc
                .tuple(
                    fc.string({ maxLength: 16 }),
                    fc.constantFrom("/", "\\", "\0"),
                    fc.string({ maxLength: 16 }),
                )
                .map(([pre, sep, post]) => `${pre}${sep}${post}`);

            fc.assert(
                fc.property(unsafeArb, (bad) => {
                    assert.throws(
                        () => sanitizeComfyFilename(bad),
                        (err: unknown) => err instanceof ComfyResponseError,
                    );
                }),
                { numRuns: 150 },
            );
        });

        it("round-trips safe alphanumeric filenames", () => {
            const safeLeafArb = fc
                .tuple(
                    fc.stringMatching(/^[A-Za-z0-9_-]{1,24}$/),
                    fc.constantFrom(".png", ".mp4", ".flac", ".glb", ".txt"),
                )
                .map(([stem, ext]) => `${stem}${ext}`);

            fc.assert(
                fc.property(safeLeafArb, (leaf) => {
                    assert.strictEqual(sanitizeComfyFilename(leaf), leaf);
                }),
                { numRuns: 150 },
            );
        });
    });

    describe("ComfyUI HTTP response validators", () => {
        it("validatePromptResponse never throws non-ComfyResponseError on arbitrary JSON", () => {
            fc.assert(
                fc.property(fc.jsonValue(), (body) => {
                    try {
                        const res = validatePromptResponse(body);
                        assert.strictEqual(typeof res.prompt_id, "string");
                        assert.ok(res.prompt_id.length > 0);
                        assert.strictEqual(typeof res.number, "number");
                        assert.deepStrictEqual(res.node_errors, {});
                    } catch (err) {
                        assert.ok(err instanceof ComfyResponseError);
                    }
                }),
                { numRuns: 150 },
            );
        });

        it("validateHistoryEntry and validateHistoryResponse handle prototype keys safely", () => {
            fc.assert(
                fc.property(fc.jsonValue(), keyOrProtoArb, (body, promptId) => {
                    try {
                        const res = validateHistoryResponse(body, promptId);
                        if (res !== null) {
                            assert.strictEqual(typeof res.status.completed, "boolean");
                            assert.strictEqual(typeof res.status.status_str, "string");
                            assert.strictEqual(typeof res.outputs, "object");
                        }
                    } catch (err) {
                        assert.ok(err instanceof ComfyResponseError);
                    }

                    try {
                        const entry = validateHistoryEntry(body);
                        const collected = collectOutputs(entry);
                        assert.ok(Array.isArray(collected.refs));
                        assert.ok(Array.isArray(collected.inlineText));
                        assert.strictEqual(typeof isFrameSequence(collected.refs), "boolean");
                    } catch (err) {
                        assert.ok(err instanceof ComfyResponseError);
                    }
                }),
                { numRuns: 150 },
            );
        });
    });

    describe("workflowInjection & graph analysis", () => {
        it("analyzeGraph, injectRequest, and collectModelReferences are total over arbitrary graphs", () => {
            const jobArb: fc.Arbitrary<JobRequest> = fc.record({
                kind: fc.constantFrom("image", "video", "audio", "3d", "inference"),
                preset_id: keyOrProtoArb,
                run_id: fc.string({ minLength: 1, maxLength: 16 }),
                workspace_path: fc.constant("/workspace"),
                created_at: fc.constant("2026-01-01T00:00:00.000Z"),
                inputs: fc.record(
                    {
                        prompt: keyOrProtoArb,
                        negative_prompt: fc.option(keyOrProtoArb, { nil: undefined }),
                        seed: fc.option(fc.double({ noNaN: true, noDefaultInfinity: true, min: 0, max: SEED_MAX }), {
                            nil: undefined,
                        }),
                        steps: fc.option(fc.double({ noNaN: true, noDefaultInfinity: true, min: 1, max: 100 }), {
                            nil: undefined,
                        }),
                        cfg_scale: fc.option(fc.double({ noNaN: true, noDefaultInfinity: true, min: 0, max: 30 }), {
                            nil: undefined,
                        }),
                        width: fc.option(fc.double({ noNaN: true, noDefaultInfinity: true, min: 64, max: 2048 }), {
                            nil: undefined,
                        }),
                        height: fc.option(fc.double({ noNaN: true, noDefaultInfinity: true, min: 64, max: 2048 }), {
                            nil: undefined,
                        }),
                        fps: fc.option(fc.integer({ min: 1, max: 60 }), { nil: undefined }),
                        frame_count: fc.option(fc.double({ noNaN: true, noDefaultInfinity: true, min: 1, max: 450 }), {
                            nil: undefined,
                        }),
                    },
                    { requiredKeys: ["prompt"] },
                ),
            });

            fc.assert(
                fc.property(
                    workflowArb,
                    jobArb,
                    fc.option(keyOrProtoArb, { nil: undefined }),
                    (wf, req, checkpoint) => {
                        const analysis = analyzeGraph(wf);
                        if (analysis.positiveNodeId !== null) {
                            assert.ok(Object.prototype.hasOwnProperty.call(wf, analysis.positiveNodeId));
                        }
                        if (analysis.negativeNodeId !== null) {
                            assert.ok(Object.prototype.hasOwnProperty.call(wf, analysis.negativeNodeId));
                        }
                        if (analysis.latentNodeId !== null) {
                            assert.ok(Object.prototype.hasOwnProperty.call(wf, analysis.latentNodeId));
                        }

                        const refs = collectModelReferences(wf);
                        for (const r of refs) {
                            assert.notStrictEqual(r.input, "sampler_name");
                            assert.ok(r.input.endsWith("_name"));
                        }

                        const clone = JSON.parse(JSON.stringify(wf)) as ApiWorkflow;
                        const report = injectRequest(clone, req, { checkpoint });
                        assert.ok(Number.isInteger(report.injected) && report.injected >= 0);
                        assert.ok(Array.isArray(report.warnings));
                    },
                ),
                { numRuns: 150 },
            );
        });

        it("followLink and isNodeLink reject prototype properties that are not own nodes", () => {
            fc.assert(
                fc.property(workflowArb, keyOrProtoArb, fc.integer({ min: 0, max: 4 }), (wf, targetId, slot) => {
                    assert.strictEqual(isNodeLink([targetId, slot]), true);
                    const node: WorkflowNode = { inputs: { ref: [targetId, slot] } };
                    const resolved = followLink(wf, node, "ref");
                    if (resolved !== null) {
                        assert.ok(Object.prototype.hasOwnProperty.call(wf, resolved));
                    }
                }),
                { numRuns: 150 },
            );
        });

        it("substitutePlaceholders never leaks Object.prototype functions into workflow inputs", () => {
            fc.assert(
                fc.property(
                    workflowArb,
                    fc.dictionary(fc.string({ minLength: 1, maxLength: 16 }), fc.option(fc.string({ maxLength: 32 }), { nil: undefined })),
                    (wf, map) => {
                        const clone = JSON.parse(JSON.stringify(wf)) as ApiWorkflow;
                        const result = substitutePlaceholders(clone, map);
                        assert.ok(result.substituted >= 0);
                        for (const node of Object.values(clone)) {
                            if (!node?.inputs) continue;
                            for (const val of Object.values(node.inputs)) {
                                assert.notStrictEqual(typeof val, "function");
                            }
                        }
                    },
                ),
                { numRuns: 150 },
            );
        });

        it("snapToFrameGrid produces valid k*step + 1 frame counts >= rounded input", () => {
            fc.assert(
                fc.property(
                    fc.double({ noNaN: true, noDefaultInfinity: true, min: 1, max: 2_000 }),
                    fc.integer({ min: 2, max: 16 }),
                    (frames, step) => {
                        const snapped = snapToFrameGrid(frames, step);
                        const rounded = toInt(frames);
                        assert.ok(Number.isInteger(snapped));
                        assert.strictEqual((snapped - 1) % step, 0);
                        assert.ok(snapped >= rounded);
                        assert.ok(snapped - rounded < step);
                    },
                ),
                { numRuns: 200 },
            );
        });
    });

    describe("retrieval, preflight & registry prototype safety", () => {
        it("explainEmptyOutputs and classifyArtifact handle arbitrary strings and prototype keys", () => {
            fc.assert(
                fc.property(
                    fc.array(keyOrProtoArb, { maxLength: 12 }),
                    fc.string({ maxLength: 32 }),
                    fc.constantFrom(...FILE_OUTPUT_KEYS),
                    (classes, filename, key) => {
                        const msg = explainEmptyOutputs(classes);
                        assert.strictEqual(typeof msg, "string");
                        assert.ok(msg.length > 0);

                        const kind = classifyArtifact(filename, key);
                        assert.ok(["image", "video", "audio", "model3d", "text"].includes(kind));
                    },
                ),
                { numRuns: 150 },
            );
        });

        it("preflightPreset, packInfo, and requiredInputs ignore Object.prototype collisions", async () => {
            await fc.assert(
                fc.asyncProperty(
                    fc.array(keyOrProtoArb, { maxLength: 8 }),
                    fc.array(keyOrProtoArb, { maxLength: 6 }),
                    async (tokens, inputs) => {
                        for (const t of tokens) {
                            const info = packInfo(t);
                            assert.ok(info === undefined || typeof info === "object");
                        }

                        const preset: KbPreset = {
                            id: "fuzz-preset",
                            name: "Fuzz Preset",
                            profile: "image",
                            kind: "image",
                            placeholders: tokens,
                            history_output_keys: ["images"],
                            requires: {
                                class_types: tokens,
                                packs: tokens,
                                models: inputs.map((inp, idx) => ({
                                    nodeId: String(idx),
                                    classType: "Loader",
                                    input: inp,
                                    file: "model.safetensors",
                                })),
                            },
                            workflow: {},
                        };

                        const reqs = requiredInputs(preset);
                        for (const desc of reqs) {
                            assert.strictEqual(typeof desc.token, "string");
                            assert.strictEqual(typeof desc.field, "string");
                        }

                        const foldersRequested: string[] = [];
                        const preflight = await preflightPreset(preset, {
                            hasClass: async () => true,
                            listModels: async (folder) => {
                                assert.strictEqual(typeof folder, "string");
                                foldersRequested.push(folder);
                                return ["model.safetensors"];
                            },
                        });
                        assert.strictEqual(typeof preflight.ok, "boolean");
                    },
                ),
                { numRuns: 100 },
            );
        });
    });

    describe("URL, WebSocket events, input/path/video guards & backoff", () => {
        it("validateComfyUrl and toWebSocketUrl preserve scheme and clientId invariants", () => {
            fc.assert(
                fc.property(fc.string({ maxLength: 80 }), fc.string({ maxLength: 32 }), (rawUrl, clientId) => {
                    const res = validateComfyUrl(rawUrl);
                    if (res.valid) {
                        assert.strictEqual(typeof res.value, "string");
                        assert.ok(
                            res.value!.startsWith("http://") ||
                                res.value!.startsWith("https://") ||
                                res.value!.toLowerCase().startsWith("http://") ||
                                res.value!.toLowerCase().startsWith("https://"),
                        );
                        assert.ok(!res.value!.endsWith("/"));

                        const wsUrl = toWebSocketUrl(res.value!, clientId);
                        assert.ok(wsUrl.startsWith("ws://") || wsUrl.startsWith("wss://"));
                        assert.ok(wsUrl.includes(`clientId=${encodeURIComponent(clientId)}`));
                    } else {
                        assert.strictEqual(typeof res.error, "string");
                    }
                }),
                { numRuns: 150 },
            );
        });

        it("interpretMessage filters foreign prompt_ids and never throws on arbitrary payloads", () => {
            const msgArb = fc.record(
                {
                    type: fc.oneof(
                        fc.constantFrom(
                            "progress",
                            "executing",
                            "execution_success",
                            "execution_error",
                            "execution_interrupted",
                            "status",
                        ),
                        keyOrProtoArb,
                    ),
                    data: fc.dictionary(keyOrProtoArb, fc.jsonValue(), { maxKeys: 6 }),
                },
                { requiredKeys: [] },
            );

            fc.assert(
                fc.property(msgArb, fc.string({ minLength: 1, maxLength: 24 }), (msg, promptId) => {
                    const out = interpretMessage(msg, promptId);
                    if (
                        msg.data &&
                        typeof msg.data.prompt_id === "string" &&
                        msg.data.prompt_id !== promptId
                    ) {
                        assert.strictEqual(out, null);
                    }
                }),
                { numRuns: 150 },
            );
        });

        it("parseSeed, validatePrompt, validateVideoLimits, validateExecutablePath & nextDelay uphold bounds", () => {
            fc.assert(
                fc.property(
                    fc.string({ maxLength: 64 }),
                    fc.double({ min: -10, max: 30 }),
                    fc.double({ min: -10, max: 120 }),
                    fc.integer({ min: 0, max: 50 }),
                    fc.double({ noNaN: true, noDefaultInfinity: true, min: 0, max: 1 }),
                    (raw, duration, fps, attempt, rand) => {
                        const seed = parseSeed(raw);
                        if (seed.valid && seed.value !== undefined) {
                            assert.ok(Number.isInteger(seed.value));
                            assert.ok(seed.value >= 0 && seed.value <= SEED_MAX);
                        }

                        const prompt = validatePrompt(raw);
                        if (prompt.valid) {
                            assert.ok(prompt.value!.length >= 1 && prompt.value!.length <= PROMPT_MAX_LENGTH);
                        }

                        const vid = validateVideoLimits(duration, fps);
                        if (vid.valid) {
                            assert.ok(duration >= MIN_DURATION_SECONDS && duration <= MAX_DURATION_SECONDS);
                            assert.ok(fps >= MIN_FPS && fps <= MAX_FPS);
                            assert.ok(Math.ceil(duration * fps) <= MAX_FRAME_COUNT);
                        }

                        const execRes = validateExecutablePath(raw, "codecomfy.ffmpegPath", "ffmpeg");
                        assert.ok(execRes.mode === "explicit" || execRes.mode === "path-lookup");

                        const delay = nextDelay(attempt, {}, rand);
                        assert.ok(Number.isInteger(delay) && delay >= 0);
                    },
                ),
                { numRuns: 150 },
            );
        });
    });

    describe("PNG metadata chunk parser", () => {
        let tmpDir: string;

        before(() => {
            tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codecomfy-fuzz-"));
        });

        after(() => {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        });

        it("never throws on arbitrary or truncated PNG binary streams", () => {
            const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
            const bufArb = fc.oneof(
                fc.uint8Array({ maxLength: 256 }).map((u8) => Buffer.from(u8)),
                fc
                    .tuple(
                        fc.constantFrom("tEXt", "zTXt", "iTXt", "IHDR", "IEND"),
                        fc.uint8Array({ maxLength: 128 }),
                        fc.boolean(),
                    )
                    .map(([chunkType, payload, corruptLen]) => {
                        const lenBuf = Buffer.alloc(4);
                        lenBuf.writeUInt32BE(corruptLen ? payload.length + 9999 : payload.length, 0);
                        const typeBuf = Buffer.from(chunkType, "latin1");
                        const crcBuf = Buffer.alloc(4);
                        return Buffer.concat([pngSig, lenBuf, typeBuf, Buffer.from(payload), crcBuf]);
                    }),
            );

            let idx = 0;
            fc.assert(
                fc.property(bufArb, (buf) => {
                    const file = path.join(tmpDir, `sample-${idx++}.png`);
                    fs.writeFileSync(file, buf);
                    const chunks = readPngTextChunks(file);
                    assert.ok(Array.isArray(chunks));
                    const wf = readPngWorkflow(file);
                    assert.strictEqual(typeof wf.ok, "boolean");
                    const api = extractApiGraph(file);
                    assert.ok(api === null || typeof api === "object");
                }),
                { numRuns: 100 },
            );
        });
    });
});
