import { bootstrapNativeStrokeFromIngress as bootstrapNativeStrokeFromIngressImpl } from './nativeIngressHandlers';

type NativeBootstrapParams = Parameters<typeof bootstrapNativeStrokeFromIngressImpl>[0];
type NativeStrokeBootstrapBridge = (
  nativePoint: NativeBootstrapParams['nativePoint'],
  normalized: ReturnType<typeof import('../inputUtils').parseNativeTabletSample>,
  mapped: { x: number; y: number },
  options: NativeBootstrapParams['options']
) => boolean;

interface CreateNativeStrokeBootstrapBridgeParams extends Omit<
  NativeBootstrapParams,
  'nativePoint' | 'normalized' | 'mapped' | 'options'
> {}

export function createNativeStrokeBootstrapBridge(
  params: CreateNativeStrokeBootstrapBridgeParams
): NativeStrokeBootstrapBridge {
  return (
    nativePoint: NativeBootstrapParams['nativePoint'],
    normalized: ReturnType<typeof import('../inputUtils').parseNativeTabletSample>,
    mapped: { x: number; y: number },
    options: NativeBootstrapParams['options']
  ): boolean => {
    return bootstrapNativeStrokeFromIngressImpl({
      ...params,
      nativePoint,
      normalized,
      mapped,
      options,
    });
  };
}
