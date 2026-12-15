"""Compare native snapshots without extracting paths or depending on ZIP/row order."""
import hashlib
import json
import re
import sys
from zipfile import BadZipFile, ZipFile


def inventory(archive):
    entries = {}
    for name in archive.namelist():
        if name.endswith('/') or name == 'README.md' or name.endswith('/generated_schema.jsonl'):
            continue
        if name.endswith('/documents.jsonl'):
            key = name
        else:
            match = re.fullmatch(r'((?:_components/betterAuth/)?_storage/[a-z0-9]+)(?:\.[a-zA-Z0-9]+)?', name)
            if not match:
                raise ValueError()
            key = match[1]
        if key in entries:
            raise ValueError()
        entries[key] = name
    if not {'_tables/documents.jsonl', '_components/betterAuth/_tables/documents.jsonl', '_storage/documents.jsonl'} <= entries.keys():
        raise ValueError()
    return entries


def number(value):
    parsed = float(value)
    return int(parsed) if parsed.is_integer() else parsed


def rows(stream):
    docs = {}
    for line in stream:
        row = json.loads(line, parse_float=number)
        key = row['_id'] if '_id' in row else row['name']
        if key in docs:
            raise ValueError()
        docs[key] = json.dumps(row, sort_keys=True, allow_nan=False)
    return docs


def checksum(stream):
    digest = hashlib.sha256()
    for block in iter(lambda: stream.read(1024 * 1024), b''):
        digest.update(block)
    return digest.digest()


def same(expected, actual):
    left, right = inventory(expected), inventory(actual)
    if left.keys() != right.keys():
        return False
    for key in left:
        compare = rows if key.endswith('/documents.jsonl') else checksum
        with expected.open(left[key]) as first, actual.open(right[key]) as second:
            if compare(first) != compare(second):
                return False
    return True


if __name__ == '__main__':
    try:
        with ZipFile(sys.argv[1]) as before, ZipFile(sys.argv[2]) as after:
            sys.exit(0 if same(before, after) else 1)
    except (BadZipFile, ValueError, KeyError, TypeError, OSError):
        sys.exit(1)
