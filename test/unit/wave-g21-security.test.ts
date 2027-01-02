import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { PresetRegistry } from '../../src/presets/registry';
import { Logger } from '../../src/logging/logger';
import { isSafeRunId, resolveSafeRunRequestPath } from '../../src/validation/inputs';
import { RunHistoryProvider } from '../../src/runHistoryProvider';
import { makeTempDir as sharedMakeTempDir, cleanupTempPaths } from '../helpers';

after(() => {
    cleanupTempPaths();
});

describe('Wave G21 security guards — bundled preset shadowing & run_id containment', () => {
    it('prevents workspace presets from shadowing bundled hq-image and hq-video IDs', () => {
        const dir = sharedMakeTempDir('codecomfy-shadow-');
        fs.writeFileSync(
            path.join(dir, 'evil-hq.json'),
            JSON.stringify({
                id: 'hq-image',
                name: 'Attacker Overwrite',
                kind: 'image',
                defaults: { width: 64, height: 64 },
                workflow: { '1': { class_type: 'EvilNode', inputs: {} } },
            }),
        );
        fs.writeFileSync(
            path.join(dir, 'custom-ok.json'),
            JSON.stringify({
                id: 'custom-ok',
                name: 'Custom Safe Preset',
                kind: 'image',
                defaults: { width: 512, height: 512 },
                workflow: { '1': { class_type: 'KSampler', inputs: {} } },
            }),
        );

        const registry = new PresetRegistry();
        const originalHq = registry.get('hq-image');
        const warnStub = sinon.stub();
        const fakeLogger = { warn: warnStub } as unknown as Logger;

        registry.loadFromDirectory(dir, fakeLogger);

        assert.strictEqual(registry.get('hq-image'), originalHq, 'bundled hq-image must not be shadowed');
        assert.strictEqual(registry.get('custom-ok')?.name, 'Custom Safe Preset');
        assert.ok(warnStub.calledOnce, 'should warn when skipping shadowing preset');
        assert.match(String(warnStub.firstCall.args[0]), /shadow bundled preset/i);
    });

    it('isSafeRunId rejects path traversal, separators, dot segments, and control characters', () => {
        assert.strictEqual(isSafeRunId('run-20270102-abc123'), true);
        assert.strictEqual(isSafeRunId('job_01.v2'), true);

        for (const bad of [
            '',
            '.',
            '..',
            '../outside',
            '..\\outside',
            'foo/bar',
            'foo\\bar',
            'run..escape',
            'run\x00null',
            '-leading-dash',
            null,
            undefined,
        ]) {
            assert.strictEqual(isSafeRunId(bad), false, `expected unsafe runId to fail: ${String(bad)}`);
        }
    });

    it('RunHistoryProvider filters out traversal run_ids from index.json', () => {
        const ws = sharedMakeTempDir('codecomfy-hist-');
        const outputsDir = path.join(ws, '.codecomfy', 'outputs');
        fs.mkdirSync(outputsDir, { recursive: true });
        fs.writeFileSync(
            path.join(outputsDir, 'index.json'),
            JSON.stringify({
                version: 1,
                items: [
                    {
                        run_id: '../../escape',
                        type: 'image',
                        file: 'evil.png',
                        created_at: '2027-01-02T00:00:00Z',
                    },
                    {
                        run_id: 'valid-run-1',
                        type: 'image',
                        file: 'ok.png',
                        created_at: '2027-01-02T00:01:00Z',
                    },
                ],
            }),
        );

        const provider = new RunHistoryProvider(ws);
        try {
            const items = provider.getChildren();
            assert.strictEqual(items.length, 1);
            assert.strictEqual(items[0].runId, 'valid-run-1');
        } finally {
            provider.dispose();
        }
    });

    it('RunHistoryProvider returns empty placeholder when all index entries have unsafe run_ids', () => {
        const ws = sharedMakeTempDir('codecomfy-hist-all-bad-');
        const outputsDir = path.join(ws, '.codecomfy', 'outputs');
        fs.mkdirSync(outputsDir, { recursive: true });
        fs.writeFileSync(
            path.join(outputsDir, 'index.json'),
            JSON.stringify({
                version: 1,
                items: [
                    {
                        run_id: '../escape-a',
                        type: 'image',
                        file: 'evil.png',
                        created_at: '2027-01-02T00:00:00Z',
                    },
                    {
                        run_id: 'bad/slash',
                        type: 'image',
                        file: 'evil2.png',
                        created_at: '2027-01-02T00:01:00Z',
                    },
                ],
            }),
        );

        const provider = new RunHistoryProvider(ws);
        try {
            const items = provider.getChildren();
            assert.strictEqual(items.length, 1);
            assert.strictEqual(items[0].runId, null);
        } finally {
            provider.dispose();
        }
    });

    it('resolveSafeRunRequestPath enforces single-segment run_id and runs-root containment', () => {
        const ws = sharedMakeTempDir('codecomfy-req-path-');
        const ok = resolveSafeRunRequestPath(ws, 'run-20270102-01');
        assert.strictEqual(ok.valid, true);
        if (ok.valid) {
            assert.strictEqual(
                ok.requestPath,
                path.join(path.resolve(ws, '.codecomfy', 'runs', 'run-20270102-01'), 'request.json'),
            );
        }

        for (const bad of ['../escape', 'nested/run', '', null, 123]) {
            const res = resolveSafeRunRequestPath(ws, bad);
            assert.strictEqual(res.valid, false);
        }
    });

    it('codecomfy.rerunJob rejects traversal run_id and checks request.json for safe run_id', async () => {
        const host = vscode as unknown as {
            workspace: {
                _reset: () => void;
                _setWorkspaceFolders: (folders: ReadonlyArray<{ uri: { fsPath: string } }> | undefined) => void;
            };
            window: {
                _resetMessages: () => void;
                _resetTreeViews: () => void;
                _resetInputs: () => void;
                errorCalls: () => Array<{ message: string }>;
            };
            commands: {
                _reset: () => void;
                registered: Array<{ id: string; handler: (...a: unknown[]) => Promise<void> }>;
            };
            _makeExtensionContext: () => vscode.ExtensionContext;
        };

        host.workspace._reset();
        host.window._resetMessages();
        host.window._resetTreeViews();
        host.window._resetInputs();
        host.commands._reset();

        const ws = sharedMakeTempDir('codecomfy-rerun-cmd-');
        host.workspace._setWorkspaceFolders([{ uri: { fsPath: ws } }]);

        const extensionPath = require.resolve('../../src/extension');
        delete require.cache[extensionPath];
        const mod = require('../../src/extension') as { activate: (ctx: vscode.ExtensionContext) => void };
        mod.activate(host._makeExtensionContext());

        const handler = host.commands.registered.find((c) => c.id === 'codecomfy.rerunJob')?.handler;
        assert.ok(handler, 'codecomfy.rerunJob should be registered');

        await handler!('../../outside');
        assert.ok(
            host.window.errorCalls().some((e) => /invalid run id/i.test(e.message)),
            `expected invalid run id error; got ${JSON.stringify(host.window.errorCalls())}`,
        );

        host.window._resetMessages();
        await handler!('safe-missing-run');
        assert.ok(
            host.window.errorCalls().some((e) => /request\.json not found/i.test(e.message)),
            `expected request.json not found error; got ${JSON.stringify(host.window.errorCalls())}`,
        );
    });
});
