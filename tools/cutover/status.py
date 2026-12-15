"""Check one non-TTY cutover:status reply against this cycle's durable receipt."""
import json
import re
import sys


FLAGS = {
    'cronGuard', 'cronsPaused', 'paymentHeld', 'paymentsClear', 'drained',
    'authFrozen', 'legacyFrozen', 'storageFrozen', 'jobsClear', 'workClear',
}
FIELDS = FLAGS | {
    'protocol', 'target', 'revision', 'cycle', 'mode',
    'armedAt', 'heldAt', 'storageUntil', 'closedAt', 'evidence',
}
WARMUP = 105 * 60000
GRANT_LIFETIME = 65 * 60000

# (Deployment state, last native stamp) at each readback. Only arm reads
# the same journal phase both before and after its mutation.
READBACK = {
    ('arm', 'new'): {('writable', 'fresh')},
    ('arm', 'arming'): {('observing', 'fresh'), ('observing', 'armed')},
    ('hold', 'armed'): {('observing', 'armed')},
    ('hold', 'holding'): {('observing', 'held')},
    ('prepare', 'held'): {('observing', 'held')},
    ('prepare', 'closing'): {('observing', 'closed')},
    ('prepare', 'preparing'): {('preparing', 'closed')},
    ('certify', 'prepared'): {('preparing', 'closed')},
    ('certify', 'certifying'): {('preparing', 'certified')},
    ('switch', 'certified'): {('preparing', 'certified')},
    ('switch', 'freezing'): {('preparing-paused', 'certified'), ('frozen', 'certified')},
    ('switch', 'writers'): {('frozen', 'certified')},
    ('rollback', 'fenced'): {('frozen', 'certified')},
    ('rollback', 'importing'): {('frozen', 'certified')},
    ('rollback', 'restoring'): {('frozen', 'certified'), ('writable-paused', 'certified'), ('writable', 'certified')},
}

# A lost acknowledgement can leave either side of the interrupted write.
ABORT = {
    'arming': {('writable', 'fresh'), ('observing', 'fresh'), ('observing', 'armed')},
    'armed': {('observing', 'armed')},
    'holding': {('observing', 'armed'), ('observing', 'held')},
    'held': {('observing', 'held')},
    'closing': {('observing', 'held'), ('observing', 'closed')},
    'preparing': {('observing', 'closed'), ('preparing', 'closed')},
    'prepared': {('preparing', 'closed')},
    'certifying': {('preparing', 'closed'), ('preparing', 'certified')},
    'certified': {('preparing', 'certified')},
    'freezing': {('preparing', 'certified'), ('preparing-paused', 'certified'), ('frozen', 'certified')},
}


def unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError()
    return result


def require(condition):
    if not condition:
        raise ValueError()


def transition(action, phase, state, stamp):
    if action != 'rollback' or not phase.startswith(('abort-', 'thaw-')):
        require((state, stamp) in READBACK[action, phase])
        return
    step, stage = phase.split('-', 1)
    allowed = ABORT[stage]
    if step == 'thaw':
        # Frozen rollback goes through import/restoring, never a direct thaw.
        require(state != 'frozen')
        if phase == 'thaw-certifying':
            require(stamp == 'closed')  # observed proof advances to thaw-certified
        if state == 'writable' or (stage == 'freezing' and state == 'writable-paused'):
            require(any(last == stamp for _, last in allowed))
            return
    require((state, stamp) in allowed)


def check(row):
    target, revision, cycle, action, phase, armed, held, storage, closed, proof, seconds = sys.argv[1:]
    now = int(seconds) * 1000
    require(type(row) is dict and row.keys() == FIELDS)
    require(type(row['protocol']) is int and row['protocol'] == 2)
    require((row['target'], row['revision'], row['cycle']) == (target, revision, cycle))
    require(all(type(row[key]) is bool for key in FLAGS) and row['cronGuard'])
    mode, paused, drained = row['mode'], row['cronsPaused'], row['drained']
    require(mode in ('writable', 'observing', 'preparing', 'frozen'))
    frozen = mode == 'frozen'
    require(all(row[key] == frozen for key in ('authFrozen', 'legacyFrozen', 'storageFrozen')))
    require(not frozen or (paused and drained))
    state = mode if not paused or frozen else mode + '-paused'

    start, seal, until, stop = row['armedAt'], row['heldAt'], row['storageUntil'], row['closedAt']
    evidence = row['evidence']
    stamp = 'fresh'
    for value in (start, seal, stop):
        require(value is None or (type(value) is int and 0 < value < now + 1000))
    if start is None:
        require(until is None)
    else:
        require(type(until) is int and start <= until <= (seal or now + 999) + GRANT_LIFETIME)
        stamp = 'armed'
    if seal is not None:
        require(start is not None and seal >= start + WARMUP and row['paymentHeld'])
        stamp = 'held'
    if stop is not None:
        require(seal is not None and stop >= max(seal, until))
        stamp = 'closed'
    if evidence is not None:
        require(stop is not None and re.fullmatch('[a-f0-9]{64}', evidence))
        stamp = 'certified'
    transition(action, phase, state, stamp)

    # Pin the grant horizon only once sealed. The in-flight RPC may have
    # committed before readback; thaw-* must instead match the observed side.
    a, h, u, c = ('null' if value is None else str(value) for value in (start, seal, until, stop))
    require(armed == ('null' if phase in ('arming', 'abort-arming') else a))
    require(held == ('null' if phase in ('holding', 'abort-holding') else h))
    require(storage == ('null' if held == 'null' else u))
    require(closed == ('null' if phase in ('closing', 'abort-closing') else c))
    if phase in ('abort-certifying', 'thaw-certifying') and evidence is None:
        require(re.fullmatch('[a-f0-9]{64}', proof))
    else:
        require(proof == (evidence or '-'))

    if phase == 'new':
        require(row['workClear'])
    if action == 'hold':
        require(row['paymentHeld'] and now >= start + WARMUP)
    if action == 'switch' or phase == 'certifying':
        require(drained)
    if drained:
        require(mode in ('preparing', 'frozen') and evidence is not None)
    if drained or action in ('prepare', 'certify'):
        require(row['jobsClear'] and row['workClear'] and now >= until)
        # Only a frozen replacement may contain new PG payment attempts.
        require(row['paymentsClear'] or (frozen and phase in ('importing', 'restoring')))

    print(state, a, h, u, c, json.dumps(drained), evidence or '-')


if __name__ == '__main__':
    try:
        check(json.load(sys.stdin, object_pairs_hook=unique))
    except (KeyError, TypeError, ValueError):
        sys.exit(1)
