'use strict';

const { area } = require('@turf/area');
const MAX_FEATURES = 500;
const MAX_VERTICES = 50_000;
const geometryModules = Promise.all([
  import('jsts/org/locationtech/jts/io/GeoJSONReader.js'),
  import('jsts/org/locationtech/jts/operation/valid/IsValidOp.js'),
  import('jsts/org/locationtech/jts/io/GeoJSONWriter.js'),
  import('jsts/org/locationtech/jts/operation/union/UnaryUnionOp.js'),
  import('jsts/org/locationtech/jts/operation/relate/RelateOp.js'),
  import('jsts/org/locationtech/jts/operation/overlay/snap/SnapIfNeededOverlayOp.js'),
  import('jsts/org/locationtech/jts/operation/polygonize/Polygonizer.js'),
]).then(([reader, valid, writer, union, relate, overlay, polygonizer]) => ({
  Reader: reader.default, IsValid: valid.default, Writer: writer.default,
  Union: union.default, Relate: relate.default, Overlay: overlay.default, Polygonizer: polygonizer.default,
}));

class TerritoryGeometryError extends Error {
  constructor(code, feature = null) {
    super(code);
    this.code = code;
    this.feature = feature;
  }
}

function positionIsValid(point) {
  return Array.isArray(point) && point.length === 2
    && Number.isFinite(point[0]) && Math.abs(point[0]) <= 180
    && Number.isFinite(point[1]) && Math.abs(point[1]) <= 90;
}

function imagePositionIsValid(point) {
  return Array.isArray(point) && point.length === 2
    && point.every(value => Number.isFinite(value) && value >= 0 && value <= 1);
}

function validTerritoryPoint(point, coordinateSpace) {
  return coordinateSpace === 'image' ? imagePositionIsValid(point) : positionIsValid(point);
}

function checkRing(ring, index, coordinateSpace = 'wgs84') {
  const validPosition = coordinateSpace === 'image' ? imagePositionIsValid : positionIsValid;
  if (!Array.isArray(ring) || ring.length < 4 || !ring.every(validPosition)) {
    throw new TerritoryGeometryError('invalid_ring', index);
  }
  const first = ring[0];
  const last = ring.at(-1);
  if (first[0] !== last[0] || first[1] !== last[1]
      || new Set(ring.map(point => point.join(','))).size < 3) {
    throw new TerritoryGeometryError('invalid_ring', index);
  }
  if (coordinateSpace === 'wgs84' && ring.some((point, i) => i > 0 && Math.abs(point[0] - ring[i - 1][0]) > 180)) {
    throw new TerritoryGeometryError('split_antimeridian', index);
  }
}

const shortText = value => typeof value === 'string' ? value.trim().slice(0, 240) : '';

async function validateGeography(input) {
  if (input?.type !== 'FeatureCollection' || !Array.isArray(input.features)
      || !input.features.length || input.features.length > MAX_FEATURES || input.crs !== undefined) {
    throw new TerritoryGeometryError('invalid_collection');
  }
  const { Reader, IsValid } = await geometryModules;
  const reader = new Reader();
  const ids = new Set();
  let vertexCount = 0;
  let cityBoundaryCount = 0;
  const features = input.features.map((feature, index) => {
    const geometry = feature?.geometry;
    if (feature?.type !== 'Feature' || !['Polygon', 'MultiPolygon'].includes(geometry?.type)) {
      throw new TerritoryGeometryError('invalid_geometry', index);
    }
    const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
    if (!Array.isArray(polygons) || !polygons.length) {
      throw new TerritoryGeometryError('invalid_geometry', index);
    }
    for (const polygon of polygons) {
      if (!Array.isArray(polygon) || !polygon.length) throw new TerritoryGeometryError('invalid_geometry', index);
      for (const ring of polygon) {
        vertexCount += Array.isArray(ring) ? ring.length : 0;
        if (vertexCount > MAX_VERTICES) throw new TerritoryGeometryError('vertex_limit', index);
        checkRing(ring, index);
      }
    }
    const shape = reader.read({ type: geometry.type, coordinates: geometry.coordinates });
    if (!new IsValid(shape).isValid() || !(shape.getArea() > 0)) {
      throw new TerritoryGeometryError('invalid_topology', index);
    }
    const id = feature.id === undefined ? `feature-${index + 1}` : String(feature.id);
    if (!/^[a-zA-Z0-9_.:-]{1,120}$/.test(id) || ['__proto__', 'prototype', 'constructor'].includes(id) || ids.has(id)) {
      throw new TerritoryGeometryError('invalid_feature_id', index);
    }
    ids.add(id);
    const properties = feature.properties;
    const role = properties?.role === 'cityBoundary' ? 'cityBoundary' : 'district';
    if (role === 'cityBoundary' && ++cityBoundaryCount > 1) {
      throw new TerritoryGeometryError('duplicate_city_boundary', index);
    }
    const sanitized = {
      type: 'Feature',
      id,
      geometry: { type: geometry.type, coordinates: geometry.coordinates },
      properties: { name: shortText(properties?.name) || shortText(properties?.l_ar), role },
    };
    if (!(area(sanitized) > 0)) throw new TerritoryGeometryError('invalid_topology', index);
    return sanitized;
  });
  return { collection: { type: 'FeatureCollection', features }, vertexCount };
}

async function validateDomainGeometry(ring, coordinateSpace) {
  if (ring?.length > 2001) throw new TerritoryGeometryError('vertex_limit');
  checkRing(ring, null, coordinateSpace);
  const { Reader, IsValid } = await geometryModules;
  const polygon = { type: 'Polygon', coordinates: [ring] };
  const shape = new Reader().read(polygon);
  if (!new IsValid(shape).isValid() || !(shape.getArea() > 0)) {
    throw new TerritoryGeometryError('invalid_topology');
  }
  return coordinateSpace === 'image' ? { coordinateSpace, ring } : polygon;
}

function polygonGeometry(polygons) {
  return polygons.length === 1 ? { type: 'Polygon', coordinates: polygons[0] }
    : { type: 'MultiPolygon', coordinates: polygons };
}

function asPolygonGeometry(geometry) {
  return geometry.coordinateSpace === 'image' ? polygonGeometry(geometry.polygons ?? [[geometry.ring]]) : geometry;
}

function storePolygon(geometry, coordinateSpace) {
  return coordinateSpace === 'image' ? { coordinateSpace, polygons: geometry.type === 'Polygon'
    ? [geometry.coordinates] : geometry.coordinates } : geometry;
}

async function validateBoundaryGeometry(polygons, coordinateSpace, maxVertices = MAX_VERTICES) {
  if (!Array.isArray(polygons) || !polygons.length) throw new TerritoryGeometryError('invalid_geometry');
  let vertices = 0;
  for (const polygon of polygons) {
    if (!Array.isArray(polygon) || !polygon.length) throw new TerritoryGeometryError('invalid_geometry');
    for (const ring of polygon) {
      vertices += Array.isArray(ring) ? ring.length : 0;
      if (vertices > maxVertices) throw new TerritoryGeometryError('vertex_limit');
      checkRing(ring, null, coordinateSpace);
    }
  }
  const geometry = polygonGeometry(polygons);
  const { Reader, IsValid } = await geometryModules;
  const shape = new Reader().read(geometry);
  if (!new IsValid(shape).isValid() || !(shape.getArea() > 0)
      || (coordinateSpace === 'wgs84' && !(area(geometry) > 0))) {
    throw new TerritoryGeometryError('invalid_topology');
  }
  return storePolygon(geometry, coordinateSpace);
}

async function geographyBoundary(collection) {
  const explicit = collection.features.find(feature => feature.properties.role === 'cityBoundary');
  if (explicit) return { source: 'administrative', geometry: explicit.geometry };
  const { Reader, Writer, Union } = await geometryModules;
  const districts = new Reader().read({
    type: 'GeometryCollection', geometries: collection.features.map(feature => feature.geometry),
  });
  const shape = Union.union(districts);
  return { source: 'districts', geometry: new Writer().write(shape) };
}

async function boundaryCoverage(boundary, domains) {
  if (!boundary) return { boundary: null, domains: domains.map(domain => ({ ...domain, coverage: null })) };
  const { Reader, Writer, Relate, Overlay } = await geometryModules;
  const reader = new Reader();
  const writer = new Writer();
  const image = boundary.geometry.coordinateSpace === 'image';
  const boundaryShape = reader.read(asPolygonGeometry(boundary.geometry));
  const measure = shape => image ? shape.getArea() : area(writer.write(shape));
  const boundaryArea = measure(boundaryShape);
  return {
    boundary: { ...boundary, area: boundaryArea, unit: image ? 'normalized' : 'm2' },
    domains: domains.map(domain => {
      const shape = reader.read(asPolygonGeometry(domain.geometry));
      const outside = !Relate.covers(boundaryShape, shape);
      const included = outside ? Overlay.intersection(boundaryShape, shape) : shape;
      const includedArea = included.isEmpty() ? 0 : measure(included);
      return { ...domain, coverage: { outside, share: Math.min(1, includedArea / boundaryArea) } };
    }),
  };
}

async function territoryPartition(boundary, domains, markers) {
  const { Reader, Writer, Relate, Overlay } = await geometryModules;
  const reader = new Reader();
  const writer = new Writer();
  const shapes = [...domains].sort((a, b) => a.id.localeCompare(b.id))
    .map(domain => ({ domain, shape: reader.read(asPolygonGeometry(domain.geometry)) }));
  const points = markers.map(marker => ({ ...marker, point: reader.read({ type: 'Point', coordinates: marker.point }) }));
  const membership = new Map(points.map(marker => {
    const point = marker.point;
    return [marker.slug, shapes.filter(item => Relate.covers(item.shape, point)).map(item => item.domain.id)];
  }));
  if (!boundary) return { cells: [], membership };
  const mask = reader.read(asPolygonGeometry(boundary.geometry));
  const positive = shape => shape.getArea() > 0;
  const polygonal = shape => {
    const parts = [];
    const visit = item => {
      if (item.getGeometryType() === 'Polygon') { if (positive(item)) parts.push(item); }
      else if (item.getGeometryType().includes('Collection') || item.getGeometryType().startsWith('Multi')) {
        for (let i = 0; i < item.getNumGeometries(); i++) visit(item.getGeometryN(i));
      }
    };
    visit(shape);
    return parts.length ? mask.getFactory().createMultiPolygon(parts) : null;
  };
  let cells = [{ shape: mask, ids: [] }];
  for (const { domain, shape } of shapes) {
    const next = [];
    for (const cell of cells) {
      if (!cell.shape.getEnvelopeInternal().intersects(shape.getEnvelopeInternal())) {
        next.push(cell);
        continue;
      }
      const common = polygonal(Overlay.intersection(cell.shape, shape));
      if (!common) { next.push(cell); continue; }
      const remainder = polygonal(Overlay.difference(cell.shape, shape));
      if (remainder) next.push({ ...cell, shape: remainder });
      next.push({ shape: common, ids: [...cell.ids, domain.id] });
    }
    if (next.length > 5000) throw new TerritoryGeometryError('partition_limit');
    cells = next;
  }
  return { membership, cells: cells.flatMap(cell => {
    const parts = cell.shape.getGeometryType() === 'Polygon'
      ? [cell.shape] : Array.from({ length: cell.shape.getNumGeometries() }, (_, i) => cell.shape.getGeometryN(i));
    return parts.map(part => {
      const geometry = writer.write(part);
      const locations = cell.ids.length > 1 ? points.filter(item => Relate.covers(part, item.point)).map(item => item.slug) : [];
      return { ids: cell.ids, geometry, locations, area: boundary.unit === 'normalized' ? part.getArea() : area(geometry) };
    });
  }) };
}

async function editTerritoryTopology(geometries, coordinateSpace, line) {
  const { Reader, Writer, Union, Relate, Polygonizer } = await geometryModules;
  const reader = new Reader();
  const writer = new Writer();
  const shapes = geometries.map(geometry => reader.read(asPolygonGeometry(geometry)));
  if (!line) {
    const combined = Union.union(shapes[0].getFactory().createGeometryCollection(shapes));
    return [storePolygon(writer.write(combined), coordinateSpace)];
  }
  if (!Array.isArray(line) || line.length < 2 || line.length > 1000
      || !line.every(point => validTerritoryPoint(point, coordinateSpace))
      || (coordinateSpace === 'wgs84' && line.some((point, i) => i > 0 && Math.abs(point[0] - line[i - 1][0]) > 180))) {
    throw new TerritoryGeometryError('invalid_cut');
  }
  const [shape] = shapes;
  const cutter = reader.read({ type: 'LineString', coordinates: line });
  const noded = Union.union(shape.getFactory().createGeometryCollection([shape.getBoundary(), cutter]));
  const polygonizer = new Polygonizer();
  polygonizer.add(noded);
  const result = [];
  const polygons = polygonizer.getPolygons().iterator();
  while (polygons.hasNext()) {
    const part = polygons.next();
    if (Relate.covers(shape, part)) result.push(part);
  }
  if (result.length <= shape.getNumGeometries()
      || Math.abs(result.reduce((total, item) => total + item.getArea(), 0) - shape.getArea()) > shape.getArea() * 1e-8) {
    throw new TerritoryGeometryError('invalid_cut');
  }
  return result.map(part => storePolygon(writer.write(part), coordinateSpace));
}

module.exports = {
  validateGeography, validateDomainGeometry, validateBoundaryGeometry, geographyBoundary, boundaryCoverage, validTerritoryPoint,
  territoryPartition, editTerritoryTopology, TerritoryGeometryError,
};
