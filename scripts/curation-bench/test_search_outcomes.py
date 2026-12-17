import sqlite3
import unittest
import json
from search_outcomes import score, read


def call(name, **args):
    return dict(name=name, args=args, result={'success': True, 'data': {}})


def check(code, cmd='npm test'):
    return dict(name='bash', args={'command': cmd}, result={'success': not code, 'data': {'exitCode': code}})


class OutcomeTest(unittest.TestCase):
    def test_fail_edit_pass(self):
        trace = json.dumps({'events': [{'call': 0, 'outcome': 'shown'}]})
        first = [dict(name='bash', result={'data': {'searchHints': 'filters.ts:1-6'}}),
                 call('read_app_file', appId='a', filename='filters.ts'),
                 call('write_file', path='/x/apps/a/filters.ts', content='a\nb\nc'), check(1)]
        second = [call('edit_app_file_lines', appId='a', filename='filters.ts', startLine=2, endLine=2, newContent='fixed'),
                  check(0), check(0, 'npm test | tail'), call('edit_file', path='other', oldString='x', newString='y')]
        result = score([(first, trace), (second, None)])
        self.assertEqual(result['retention'], 2/3)
        for signal in ['tests_passed','tests_failed','tests_unknown','fail_edit_pass_same_command', 'later_turn_revisits', 'later_read_name_matches', 'later_edit_name_matches', 'files_unscored']:
            self.assertEqual(result[signal], 1, signal)
        self.assertNotIn('filters.ts', json.dumps(result))

    def test_legacy_and_bad_data(self):
        with sqlite3.connect(':memory:') as db:
            db.execute('CREATE TABLE messages (chat_id,role,timestamp,tool_calls)')
            db.execute("INSERT INTO messages VALUES ('x','assistant',1,'bad-json')")
            self.assertIsNone(score(read(db, 'x', 2))['retention'])
        start = call('write_file', path='x', content='aa')
        edit = call('edit_file', path='x', oldString='a', newString='b')
        self.assertIsNone(score([([start, edit], None)])['retention'])
        self.assertIsNone(score([([start, {**edit,'resultOffload': {'file':'not-read'}}], None)])['retention'])
        self.assertEqual(score([([start,{**edit,'result':{'success':False}}],None)])['retention'],1)


if __name__ == '__main__':
    unittest.main()
