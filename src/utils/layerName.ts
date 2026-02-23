interface LayerNameContext {
  name: string;
  isBackground?: boolean;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseLayerSuffix(name: string, suffixPattern: RegExp): number | null {
  const matched = suffixPattern.exec(name.trim());
  if (!matched) return null;

  const suffix = Number.parseInt(matched[1] ?? '0', 10);
  return Number.isFinite(suffix) ? suffix : null;
}

export function getNextAutoLayerName(
  layers: readonly LayerNameContext[],
  baseName = 'Layer'
): string {
  const normalizedBaseName = baseName.trim() || 'Layer';
  const suffixPattern = new RegExp(`^${escapeRegExp(normalizedBaseName)}\\s+(\\d+)$`, 'i');
  let maxSuffix = 0;

  for (const layer of layers) {
    if (layer.isBackground) continue;

    const suffix = parseLayerSuffix(layer.name, suffixPattern);
    if (suffix !== null && suffix > maxSuffix) {
      maxSuffix = suffix;
    }
  }

  return `${normalizedBaseName} ${maxSuffix + 1}`;
}
