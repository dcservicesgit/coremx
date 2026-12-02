import importlib.util
import json
import plistlib
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('mobile_prepare', Path(__file__).with_name('prepare.py'))
prepare = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prepare)


class AssociationTests(unittest.TestCase):
    def test_multiple_origins_generate_explicit_domains_and_separate_public_files(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            config = root / 'config.json'
            config.write_text(json.dumps({'COREMX_ORIGIN': '', 'FIREBASE_IOS_BUNDLE_ID': 'io.coremx.coremxMobile'}))
            output = prepare.prepare(config, 'ABCDE12345', ['AA:' * 31 + 'AA'],
                                     ['https://work.example.test', 'https://personal.example.test'], root)
            entitlements = plistlib.loads((root / 'ios/Runner/Deployment.entitlements').read_bytes())
            self.assertEqual(entitlements['com.apple.developer.associated-domains'],
                             ['webcredentials:work.example.test', 'webcredentials:personal.example.test'])
            for host in ['work.example.test', 'personal.example.test']:
                association = json.loads((output / host / '.well-known/apple-app-site-association').read_text())
                self.assertEqual(association['webcredentials']['apps'], ['ABCDE12345.io.coremx.coremxMobile'])
                self.assertTrue((output / host / '.well-known/assetlinks.json').exists())

    def test_invalid_origin_does_not_create_platform_settings(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            config = root / 'config.json'
            config.write_text('{"COREMX_ORIGIN":"http://untrusted.test"}')
            with self.assertRaises(ValueError):
                prepare.prepare(config, output_root=root)
            self.assertFalse((root / 'ios').exists())


if __name__ == '__main__':
    unittest.main()
