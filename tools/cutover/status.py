"""Check one non-TTY cutover:status reply against this cycle's durable receipt."""
import json
import sys


def unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError()
    return result


def require(condition):
    if not condition:
        raise ValueError()


def check(row):
    target, revision, cycle, action, phase, held, closed, proof, seconds = sys.argv[1:]
    now = int(seconds) * 1000
    mode, paused = row['mode'], row['cronsPaused']
    clear, drained = row['paymentsClear'], row['drained']
    start, stop, evidence = row['heldAt'], row['closedAt'], row['evidence']
    require((row['target'], row['revision'], row['cycle']) == (target, revision, cycle))
    require(row['cronGuard'] is True and row['paymentHeld'] is True)
    require(all(type(value) is bool for value in (paused, clear, drained)))
    require(all(row[key] is (mode == 'frozen') for key in ('authFrozen', 'legacyFrozen', 'storageFrozen')))
    # A mutation interrupted between commit and readback may have stamped its field.
    stage = phase.removeprefix('abort-').removeprefix('thaw-')
    if start is not None:
        require(type(start) is int and 0 < start < now + 1000)
    if stop is not None:
        require(type(stop) is int and start + 65 * 60000 <= stop < now + 1000)
    require(start == json.loads(held) or (stage == 'holding' and held == 'null' and mode == 'holding'))
    require(stop == json.loads(closed) or (stage == 'preparing' and closed == 'null' and mode == 'preparing'))
    if evidence is None:
        require(proof == '-' or stage == 'certifying')
    else:
        require(proof != '-' and evidence == proof and now >= max(start + 105 * 60000, stop + 40 * 60000))
    if mode == 'frozen':
        require(paused and drained and evidence is not None)
        # After replacement, pending payments may have come from PG.
        require(clear or phase in ('importing', 'restoring'))
    elif mode == 'preparing':
        require(start is not None and (not drained or (clear and evidence is not None)))
        if action == 'switch':
            require(clear and drained and evidence is not None)
    else:
        require(not drained and (mode == 'live' or (mode == 'holding' and stop is None)))
    if action in ('prepare', 'certify'):
        require(clear)
    state = mode if not paused or mode == 'frozen' else mode + '-paused'
    print(state, json.dumps(start), json.dumps(stop), json.dumps(drained))


if __name__ == '__main__':
    try:
        check(json.load(sys.stdin, object_pairs_hook=unique))
    except (KeyError, TypeError, ValueError):
        sys.exit(1)
