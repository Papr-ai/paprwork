"""Offline, local-only evidence from one chat. No tool execution, sidecar reads or source output."""
import argparse
import collections
import difflib
import json
from pathlib import Path
import re
import sqlite3


def obj(v):
    if isinstance(v, str):
        try:
            v = json.loads(v)
        except (ValueError, RecursionError):
            return {}
    return v if isinstance(v, dict) else {}


def target(args):
    key = args.get('path')
    if isinstance(key, str) and key:
        return re.sub(r'^.*?/(apps|Jobs)/([^/]+)/', r'\1/\2/', key)
    for prop, prefix in [('appId', 'apps'), ('jobId', 'Jobs')]:
        if args.get(prop) and args.get('filename'):
            return f"{prefix}/{args[prop]}/{args['filename']}"
    return None


def update(text, name, args):
    if name == 'write_file':
        v = args.get('content')
        return v if isinstance(v, str) and args.get('encoding', 'utf8') == 'utf8' else None
    if text is None:
        return None
    if name == 'edit_app_file_lines':
        a, b, v = (args.get(k) for k in ('startLine', 'endLine', 'newContent'))
        lines = text.split('\n')
        if isinstance(a, int) and isinstance(b, int) and 1 <= a <= b <= len(lines) and isinstance(v, str):
            lines[a-1:b] = v.split('\n') if v else []
            return '\n'.join(lines)
    else:
        old, new = args.get('oldString'), args.get('newString')
        if isinstance(old, str) and old and isinstance(new, str) and text.count(old) == 1:
            return text.replace(old, new, 1)
    return None


TEST = re.compile(r'^(?:(?:npm|pnpm|yarn) (?:run )?test(?:[:\w-]*)|(?:npx )?(?:vitest|jest)|(?:python3? -m )?pytest|node --test|go test|cargo test)(?:\s|$)')
EDITS = {'write_file', 'edit_app_file_lines', 'edit_file', 'edit_app_file'}
READS = {'read_app_file', 'read_job_file', 'read_file'}


def score(turns):
    counts = collections.Counter()
    earlier, first, current, unknown = set(), {}, {}, set()
    total = 0
    last_test_failed = False
    since_failure_edits = False
    for calls, trace in turns:
        counts['turns'] += 1
        if calls is None:
            counts['incomplete_turns'] += 1
            unknown.update(current)
            last_test_failed = False
            continue
        events = {e['call']: e for e in obj(trace).get('events', []) if isinstance(e, dict) and isinstance(e.get('call'), int)}
        counts['traced_calls'] += len(events)
        touched, suggested = set(), set()
        for i, item in enumerate(calls):
            call = obj(item)
            args = obj(call.get('args', call.get('arguments', call.get('input'))))
            name = call.get('name', call.get('toolName'))
            result = obj(call.get('result', call.get('output')))
            data = obj(result.get('data', result))
            key = target(args)
            if i in events and events[i].get('outcome') == 'shown':
                counts['hints'] += 1
                # A basename hit is a weak association, not proof the hint caused the read.
                suggested.update(re.findall(r'(?m)([\w.-]+\.[a-z]{1,5})(?=:\d+|  \()', str(data.get('searchHints', ''))[:2400]))
                for hit in obj(data.get('semanticHits')).get('hits', []) or []:
                    if isinstance(hit, dict):
                        suggested.add(str(hit.get('path', '')).split('/')[-1])
            if name == 'bash':
                cmd = str(args.get('command', '')).strip()
                if TEST.match(cmd):
                    code = data.get('exitCode')
                    if not isinstance(code, int) or re.search(r'[;&|<>`$\n]', cmd) or call.get('resultOffload'):
                        counts['tests_unknown'] += 1
                    else:
                        counts['tests_passed' if code == 0 else 'tests_failed'] += 1
                        if code == 0 and last_test_failed == cmd and since_failure_edits:
                            counts['fail_edit_pass_same_command'] += 1
                        last_test_failed = cmd if code else False
                        since_failure_edits = False
                continue
            if name not in READS | EDITS or not key:
                continue
            if call.get('resultOffload') or result.get('success') is not True or args.get('_truncatedPreview'):
                if name in EDITS:
                    counts['edits_failed' if result.get('success') is False else 'edits_unknown'] += 1
                    if result.get('success') is not False:
                        unknown.add(key)
                continue
            if key.split('/')[-1] in suggested:
                counts['later_read_name_matches' if name in READS else 'later_edit_name_matches'] += 1
            if name in READS:
                continue
            counts['edits'] += 1
            since_failure_edits = True
            if key in touched:
                counts['same_turn_reedits'] += 1
            elif key in earlier:
                counts['later_turn_revisits'] += 1
            touched.add(key)
            if key in unknown or key not in first and name != 'write_file':
                unknown.add(key)
                continue
            text = update(current.get(key), name, args)
            if text is None or len(text) > 150_000 or text.count('\n') > 1500 or total + len(text) > 4_000_000:
                unknown.add(key)
                continue
            total += len(text)
            first.setdefault(key, text)
            current[key] = text
        earlier |= touched
    counts['files_unscored'] = len(unknown)
    norm = lambda t: [s.strip() for s in t.splitlines() if s.strip()]
    for key in first.keys() - unknown:
        a, b = norm(first[key]), norm(current[key])
        counts['files_scored'] += 1
        counts['first_lines'] += len(a)
        counts['kept_lines'] += sum(block.size for block in difflib.SequenceMatcher(None, a, b, autojunk=False).get_matching_blocks())
    return {**counts, 'retention': counts['kept_lines']/counts['first_lines'] if counts['first_lines'] else None}


def read(db, chat, limit):
    columns = {r[1] for r in db.execute('PRAGMA table_info(messages)')}
    trace = 'turn_search_trace' if 'turn_search_trace' in columns else 'NULL'
    sql = f'''SELECT CASE WHEN length(COALESCE(tool_calls,'[]'))<=8000000 THEN COALESCE(tool_calls,'[]') END, {trace}
              FROM messages WHERE chat_id=? AND role='assistant' ORDER BY timestamp, rowid LIMIT ?'''
    for raw, events in db.execute(sql, (chat, limit)):
        if raw is None:
            yield None, events
            continue
        try:
            calls = json.loads(raw)
        except (ValueError, RecursionError):
            calls = None
        yield calls if isinstance(calls, list) else None, events


if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('database', type=Path)
    p.add_argument('chat')
    p.add_argument('--limit', type=int, default=200)
    a = p.parse_args()
    if a.database.name != 'chats.db' or not 1 <= a.limit <= 1000:
        p.error('Use a local chats.db and 1–1000 turns')
    db = sqlite3.connect(a.database.resolve().as_uri()+'?mode=ro', uri=True)
    db.execute('PRAGMA query_only=ON')
    print(json.dumps(score(read(db, a.chat, a.limit)), sort_keys=True))
    db.close()
