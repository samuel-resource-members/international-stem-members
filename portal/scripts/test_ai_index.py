#!/usr/bin/env python3
"""Build a tiny catalogue and the real one, without writing secrets or dist fixtures."""
from __future__ import annotations

import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('build_ai_index', Path(__file__).with_name('build_ai_index.py'))
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)


def manifest_row(name):
    return {'id': 11, 'name': name, 'size': 4, 'tag': 'resources', 'sha256': hashlib.sha256(name.encode()).hexdigest()}


class AiIndex(unittest.TestCase):
    def test_member_and_package_records_keep_hashes(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / 'catalog/courses').mkdir(parents=True)
            (root / 'catalog/papers').mkdir()
            (root / 'catalog/index.json').write_text(json.dumps({'courses': [{'course_id': 'DEMO', 'subject': 'math', 'question_count': 2}]}), encoding='utf-8')
            (root / 'catalog/courses/DEMO.json').write_text(json.dumps({'course_id': 'DEMO', 'subject': 'math', 'years': [2024, '2024']}), encoding='utf-8')
            (root / 'catalog/papers/demo.json').write_text(json.dumps({
                'group': 'demo-paper', 'course_id': 'DEMO', 'questions': [
                    {'id': 'demo-q1', 'year': 2024, 'files': [{'path': 'questions/demo.pdf', 'bytes': 3, 'sha256': 'ab' * 32, 'shard': 'demo.zip'}]},
                    {'id': 'demo-q2', 'year': 2024, 'files': [{'package': 'demo.zip', 'member': None, 'release': 'resources'}]},
                ],
            }), encoding='utf-8')
            payload, skipped = builder.assemble(root, [manifest_row('demo.zip')])
        self.assertEqual(skipped, 0)
        self.assertEqual(payload['courses'][0]['years'], ['2024'])
        kinds = {row['questionId']: row['kind'] for row in payload['files']}
        self.assertEqual(kinds, {'demo-q1': 'member', 'demo-q2': 'package'})
        self.assertEqual(payload['files'][0]['sha256'], 'ab' * 32)
        self.assertIsNone(payload['files'][1]['member'])

    def test_real_catalogue_stays_within_the_asset_limit(self):
        root = Path(__file__).resolve().parents[2]
        manifest = json.loads((Path(__file__).resolve().parents[1] / 'src/resource-manifest.json').read_text(encoding='utf-8'))
        payload, _skipped = builder.assemble(root, manifest)
        encoded = json.dumps(payload, ensure_ascii=False, separators=(',', ':')).encode()
        self.assertGreater(len(payload['files']), 1000)
        self.assertLess(len(encoded), 20 * 1024 * 1024)
        self.assertTrue(all(row['asset'] for row in payload['files']))
        self.assertNotIn(b'smk_', encoded)
        self.assertNotIn(b'ghp_', encoded)


if __name__ == '__main__':
    unittest.main()
