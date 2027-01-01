import type { ButtonHTMLAttributes, ReactNode } from 'react';
export { NumberInput } from './NumberInput';
export { ScrubSlider } from './ScrubSlider';
export { SchemaPanel } from './SchemaPanel';

export function ToolbarGroup({ name, children }: { name: string; children: ReactNode }) {
  return <div className={'toolbar-section ' + name}>{children}</div>;
}
type ButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'style' | 'color' | 'type'>;
export function IconButton(props: ButtonProps & { title: string }) {
  return <button type="button" {...props} />;
}
export function ColorSwatch({ color, ...button }: ButtonProps & { color: string }) {
  return <button type="button" {...button} style={{ backgroundColor: color }} />;
}
