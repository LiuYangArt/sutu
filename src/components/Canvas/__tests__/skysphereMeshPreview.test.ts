import { describe, expect, it } from 'vitest';
import { SKYSPHERE_PREVIEW_FOV_DEGREES } from '../canvasUi/skyspherePreview';
import {
  createSkysphereMesh,
  SKYSPHERE_SOURCE_TEXTURE_USAGE,
  SKYSPHERE_MESH_LATITUDE_SEGMENTS,
  SKYSPHERE_MESH_LONGITUDE_SEGMENTS,
} from '../canvasUi/skysphereMeshPreview';

const VERTEX_STRIDE_FLOATS = 5;

describe('skysphere mesh preview', () => {
  it('uses the planned 55 degree vertical FOV', () => {
    expect(SKYSPHERE_PREVIEW_FOV_DEGREES).toBe(55);
  });

  it('builds a high subdivision UV sphere mesh', () => {
    const mesh = createSkysphereMesh();
    expect(mesh.vertices.length).toBe(
      (SKYSPHERE_MESH_LONGITUDE_SEGMENTS + 1) *
        (SKYSPHERE_MESH_LATITUDE_SEGMENTS + 1) *
        VERTEX_STRIDE_FLOATS
    );
    expect(mesh.indices.length).toBe(
      SKYSPHERE_MESH_LONGITUDE_SEGMENTS * SKYSPHERE_MESH_LATITUDE_SEGMENTS * 6
    );
  });

  it('creates source textures with external canvas copy requirements', () => {
    expect(SKYSPHERE_SOURCE_TEXTURE_USAGE).toBe(0x04 | 0x02 | 0x10);
  });

  it('duplicates seam vertices with continuous positions and 0..1 UVs', () => {
    const mesh = createSkysphereMesh();
    const seamLatitude = Math.floor(SKYSPHERE_MESH_LATITUDE_SEGMENTS / 2);
    const rowStride = SKYSPHERE_MESH_LONGITUDE_SEGMENTS + 1;
    const first = seamLatitude * rowStride * VERTEX_STRIDE_FLOATS;
    const last =
      (seamLatitude * rowStride + SKYSPHERE_MESH_LONGITUDE_SEGMENTS) * VERTEX_STRIDE_FLOATS;

    expect(mesh.vertices[first]).toBeCloseTo(mesh.vertices[last] ?? 0, 6);
    expect(mesh.vertices[first + 1]).toBeCloseTo(mesh.vertices[last + 1] ?? 0, 6);
    expect(mesh.vertices[first + 2]).toBeCloseTo(mesh.vertices[last + 2] ?? 0, 6);
    expect(mesh.vertices[first + 3]).toBe(0);
    expect(mesh.vertices[last + 3]).toBe(1);
  });
});
