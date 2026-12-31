import { createRoot } from 'react-dom/client';
import { useState } from 'react';
import { ToolbarGroup, IconButton, ColorSwatch, SchemaPanel } from './index';
function Preview() {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState('');
  return (
    <>
      <ToolbarGroup name="sample">
        <ColorSwatch color="#1464c8" aria-label="Blue" onClick={() => setResult('Blue')}>
          Blue
        </ColorSwatch>
        <IconButton title="Clear" onClick={() => setResult('')}>
          ×
        </IconButton>
      </ToolbarGroup>
      <SchemaPanel
        fields={[
          { id: 'strength', label: 'Strength', min: 0, max: 1, step: 0.001, initial: 0.5 },
          {
            id: 'radius',
            label: 'Radius',
            min: 1,
            max: 64,
            step: 1,
            initial: 8,
            enabledBy: 'strength',
          },
        ]}
        busy={busy}
        applyLabel="Apply"
        cancelLabel="Cancel"
        submit={(v) => {
          setResult(JSON.stringify(v));
          setBusy(true);
        }}
        cancel={() => {
          setBusy(false);
          setResult('Cancelled');
        }}
      />
      <output>{result}</output>
    </>
  );
}
createRoot(document.getElementById('kit')!).render(<Preview />);
