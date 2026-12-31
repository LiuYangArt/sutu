"""Export the target process's trace diagnostics. Never infer display from submission."""
import json
import subprocess
import sys
import tempfile
from pathlib import Path
from xml.etree import ElementTree


def rows(folder, output, schema):
    xml = output / (schema + '.xml')
    subprocess.run(['xcrun', 'xctrace', 'export', '--input', str(folder / 'metal.trace'),
                    '--xpath', f"/trace-toc/run[@number='1']/data/table[@schema='{schema}']",
                    '--output', str(xml)], check=True)
    # Xcode stores repeated values by XML id. ids are local to one exported table.
    values = {}
    columns = []
    for _, element in ElementTree.iterparse(xml):
        if element.tag == 'mnemonic':
            columns.append(element.text)
        if 'id' in element.attrib:
            value = element.text
            if element.tag == 'process':
                pid = element.find('pid')
                if pid is not None:
                    value = values[pid.get('ref')] if pid.get('ref') else pid.text
            values[element.get('id')] = value
        if element.tag != 'row':
            continue
        if len(columns) != len(element):
            raise ValueError('Unexpected xctrace column layout: ' + schema)
        yield dict(zip(columns, [values[v.get('ref') or v.get('id')]
                                 if v.get('ref') or v.get('id') else v.text for v in element]))
        element.clear()
    if not columns:
        raise ValueError('Missing xctrace schema: ' + schema)


def main(folder):
    if folder.parent != Path('artifacts/v2').resolve() or not folder.name.startswith('platform-'):
        raise ValueError('Expected isolated platform directory')
    manifest = json.loads((folder / 'manifest.json').read_text())
    if manifest['mode'] != '--record' or manifest['platform'] != 'darwin':
        raise ValueError('Expected macOS recording')
    pid = str(manifest['pid'])
    output = Path(tempfile.mkdtemp(prefix='tables-', dir=folder))
    print(output, flush=True)

    def owned(schema):
        for row in rows(folder, output, schema):
            if row.get('process') == pid:
                yield row

    submitted = {}
    for row in owned('metal-application-command-buffer-submissions'):
        key = row['cmdbuffer-id']
        if not key or key in submitted:
            raise ValueError('Ambiguous command buffer')
        submitted[key] = row['start']
    requests = []
    surfaces = set()
    for row in owned('ca-client-present-request'):
        key = row['cmdbuffer-id']
        if row['surface-id']:
            surfaces.add(row['surface-id'])
        requests.append({'buffer': key, 'submit': submitted.get(key),
                         'surface': row['surface-id'], 'request': row['timestamp']})
    callbacks = [{k: r[k] for k in ('drawable-id', 'status', 'at-time')}
                 for r in owned('ca-client-presented-handler')]
    candidates = sum(r['surface-id'] in surfaces
                     for r in rows(folder, output, 'displayed-surfaces-interval'))
    # Surface IDs can be reused. These tables alone lack the per-content lifetime.
    result = dict(pid=pid, submitted=len(submitted), requests=requests, callbacks=callbacks,
                  candidateIntervals=candidates, hardwareApproval=False, matchedContent=None)
    with (output / 'diagnostic.json').open('x') as stream:
        json.dump(result, stream, indent=2)
    print(json.dumps(result))


if __name__ == '__main__':
    main(Path(sys.argv[1]).resolve())
