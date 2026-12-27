import pathlib
import runpy
import unittest
from unittest.mock import MagicMock, patch

from argon2 import PasswordHasher, Type, extract_parameters


class OwnerPasswordCLI(unittest.TestCase):
    script = pathlib.Path(__file__).resolve().parents[1] / 'scripts/owner-password.py'

    def test_eleven_characters_rejected_before_any_write(self):
        with patch('getpass.getpass', return_value='x' * 11), patch('pathlib.Path.read_text') as read, patch('app.store.db') as db:
            with self.assertRaisesRegex(SystemExit, 'too short'):
                runpy.run_path(str(self.script), run_name='__main__')
            read.assert_not_called()
            db.assert_not_called()

    def test_twelve_characters_rotate_and_invalidate_sessions(self):
        password = 'x' * 12
        connection = MagicMock()
        with patch('getpass.getpass', side_effect=[password, password]) as prompt, patch('pathlib.Path.read_text', return_value='OWNER_PASSWORD_HASH_B64=old\nOTHER=preserved\n'), patch('pathlib.Path.write_text') as write, patch('pathlib.Path.unlink') as unlink, patch('app.store.db') as db, patch('builtins.print'):
            db.return_value.__enter__.return_value = connection
            runpy.run_path(str(self.script), run_name='__main__')
            self.assertIn('at least 12 characters', prompt.call_args_list[0].args[0])
            import base64
            text = write.call_args.args[0]
            encoded = base64.b64decode(text.splitlines()[0].split('=', 1)[1]).decode()
            self.assertTrue(PasswordHasher().verify(encoded, password))
            params = extract_parameters(encoded)
            self.assertEqual((params.type, params.memory_cost, params.time_cost, params.parallelism, params.salt_len, params.hash_len), (Type.ID, 65536, 3, 4, 16, 32))
            self.assertIn('OTHER=preserved\n', text)
            connection.execute.assert_called_once_with('DELETE FROM sessions')
            unlink.assert_called_once_with(missing_ok=True)

    def test_confirmation_mismatch_rejected_before_any_write(self):
        with patch('getpass.getpass', side_effect=['x' * 12, 'y' * 12]), patch('pathlib.Path.read_text') as read, patch('app.store.db') as db:
            with self.assertRaisesRegex(SystemExit, 'mismatch'):
                runpy.run_path(str(self.script), run_name='__main__')
            read.assert_not_called()
            db.assert_not_called()
