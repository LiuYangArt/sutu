type DestroyableGpuResource = {
  destroy: () => void;
};

type MappableGpuBuffer = DestroyableGpuResource & {
  mapState?: GPUBufferMapState;
  unmap?: () => void;
};

function destroyResource(resource: DestroyableGpuResource | null | undefined): void {
  if (!resource) {
    return;
  }

  const maybeMappable = resource as MappableGpuBuffer;
  if (maybeMappable.mapState === 'mapped' && typeof maybeMappable.unmap === 'function') {
    try {
      maybeMappable.unmap();
    } catch {
      // Ignore unmap failures during teardown.
    }
  }

  try {
    resource.destroy();
  } catch {
    // Ignore destroy failures during teardown.
  }
}

export function deferGpuResourceDestroy(
  device: GPUDevice,
  ...resources: Array<DestroyableGpuResource | null | undefined>
): void {
  if (resources.length === 0) {
    return;
  }

  const pendingResources = resources.filter((resource): resource is DestroyableGpuResource =>
    Boolean(resource)
  );
  if (pendingResources.length === 0) {
    return;
  }

  void device.queue
    .onSubmittedWorkDone()
    .catch(() => undefined)
    .finally(() => {
      for (const resource of pendingResources) {
        destroyResource(resource);
      }
    });
}
