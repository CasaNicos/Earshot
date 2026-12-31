"""Notes from looking at the contact sheets.

  review.py reject <key>... [-- reason]     never use the photo currently chosen for these entries
  review.py drop <key>... [-- reason]       publish nothing for these entries
  review.py colour <key>=<Colour> ...       the photographed car's colour (a catalogue name)
  review.py plate <key> x0,y0,x1,y1 ...     blank this box of the published picture as well (pixels)
  review.py pick <key> <File:title>         use this candidate
  review.py us <key>...                     only photos taken in the US or Canada (the car looks different elsewhere)

They are kept in rejects.tsv and overrides.json next to this script; run publish.py afterwards.
"""
import sys

from common import *
from publish import choose, rejects
from spans import load_generations


def main():
    cmd, args = sys.argv[1], sys.argv[2:]
    reason = ''
    if '--' in args:
        reason = ' '.join(args[args.index('--') + 1:])
        args = args[:args.index('--')]
    gens = {e['key']: e for e in load_generations()}
    over = read_json(OVERRIDES, {}) or {}
    colours = {c['name'] for c in catalogue()['colors']}
    if cmd in ('reject', 'drop'):
        rej = rejects()
        lines = []
        for k in args:
            if k not in gens:
                sys.exit(f'unknown entry {k}')
            if cmd == 'drop':
                lines.append(f'key:{k}\t{reason}')
                continue
            x = choose(gens[k], rej, over.get(k, {}))
            if x:
                lines.append(f"{x['title']}\t{k}: {reason}")
                over.get(k, {}).pop('pick', None)
        with open(REJECTS, 'a') as f:
            f.write(''.join(l + '\n' for l in lines))
        print(f'{len(lines)} noted')
    elif cmd == 'colour':
        for a in args:
            k, _, c = a.partition('=')
            if k not in gens or c not in colours:
                sys.exit(f'bad {a}')
            over.setdefault(k, {})['colour'] = c
    elif cmd == 'plate':
        k = args[0]
        if k not in gens:
            sys.exit(f'unknown entry {k}')
        over.setdefault(k, {}).setdefault('plates', []).extend([[float(v) for v in b.split(',')] for b in args[1:]])
    elif cmd == 'us':
        for k in args:
            if k not in gens:
                sys.exit(f'unknown entry {k}')
            over.setdefault(k, {})['us'] = True
    elif cmd == 'pick':
        over.setdefault(args[0], {})['pick'] = args[1]
    write_json_atomic(OVERRIDES, over)


if __name__ == '__main__':
    main()
