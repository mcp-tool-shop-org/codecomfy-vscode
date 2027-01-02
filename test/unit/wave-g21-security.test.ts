import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as sinon from 'sinon';
import { PresetRegistry } from '../../src/presets/registry';
import { Logger } from '../../src/logging/logger';
import { isSafeRunId } from '../../src/validation/inputs';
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
});
