"""Model-free proof of native process termination and sanitized bounded IPC."""
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from app.infra import embedding_runtime as runtime


class BoundedEmbedding(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='graphstead-embedding-proof-', dir='/tmp')
        self.root = Path(self.temp.name)
        self.cache = self.root/'multilingual-fixture'; self.cache.mkdir()
        for name, value in [('model.onnx', b'fixture-only'), ('tokenizer.json', b'{}'), ('config.json', b'{}')]:
            (self.cache/name).write_bytes(value)

    def tearDown(self): self.temp.cleanup()

    def test_fingerprint_covers_tokenizer_and_rejects_ambiguous_weights(self):
        original = runtime.fingerprint(self.cache)
        (self.cache/'tokenizer.json').write_text('{"changed":true}')
        self.assertNotEqual(runtime.fingerprint(self.cache), original)
        (self.cache/'other.onnx').write_bytes(b'other')
        with self.assertRaises(RuntimeError): runtime.fingerprint(self.cache)

    def test_wall_timeout_terminates_and_reaps_actual_process(self):
        script = self.root/'sleep.py'; pid_file = self.root/'pid'
        script.write_text('import os,time\nfrom pathlib import Path\nPath('+repr(str(pid_file))+').write_text(str(os.getpid()))\ntime.sleep(60)\n')
        with patch.object(runtime.sys, 'platform', 'linux'), patch.object(runtime, '__file__', str(script)), patch.object(runtime, 'WALL_SECONDS', .3):
            with self.assertRaisesRegex(RuntimeError, 'resource limit'):
                runtime.run_embeddings(['synthetic'], self.cache)
        self.assertTrue(pid_file.exists())
        with self.assertRaises(ProcessLookupError): os.kill(int(pid_file.read_text()), 0)

    def test_child_environment_is_allowlisted_and_generation_is_bound(self):
        script = self.root/'fixture.py'
        script.write_text('import json,os,sys\np=json.load(sys.stdin)\nassert "DB_PASSWORD" not in os.environ\nassert os.environ["HF_HUB_OFFLINE"]=="1"\njson.dump({"fingerprint":p["fingerprint"],"embeddings":[[0.0]*384 for text in p["texts"]]},sys.stdout)\n')
        with patch.object(runtime.sys, 'platform', 'linux'), patch.object(runtime, '__file__', str(script)), patch.dict(os.environ, {'DB_PASSWORD':'synthetic-marker'}):
            self.assertEqual(len(runtime.run_embeddings(['synthetic'], self.cache)[0]), 384)
            with self.assertRaisesRegex(RuntimeError, 'generation changed'):
                runtime.run_embeddings(['synthetic'], self.cache, expected='old-generation')
        with patch.object(runtime.sys, 'platform', 'darwin'):
            with self.assertRaisesRegex(RuntimeError, 'bounded Linux'):
                runtime.run_embeddings(['synthetic'], self.cache)

    def test_invalid_native_output_fails_closed(self):
        script = self.root/'invalid.py'
        script.write_text('import json,sys\np=json.load(sys.stdin)\njson.dump({"fingerprint":p["fingerprint"],"embeddings":[[True]*384]},sys.stdout)\n')
        with patch.object(runtime.sys, 'platform', 'linux'), patch.object(runtime, '__file__', str(script)):
            with self.assertRaises(RuntimeError): runtime.run_embeddings(['synthetic'], self.cache)


if __name__ == '__main__': unittest.main()
