/**
 * templates.js — OpenFOAM file content generators
 */

const FOAM_HEADER = (cls, location, obj) => `/*--------------------------------*- C++ -*----------------------------------*\\
  =========                 |
  \\\\      /  F ield         | OpenFOAM: The Open Source CFD Toolbox
   \\\\    /   O peration     |
    \\\\  /    A nd           |
     \\\\/     M anipulation  |
\\*---------------------------------------------------------------------------*/
FoamFile
{
    format      ascii;
    class       ${cls};
    location    "${location}";
    object      ${obj};
}
// * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * //

`;

// ─── system/controlDict ──────────────────────────────────────────────────────

export function genControlDict(s) {
  return FOAM_HEADER('dictionary', 'system', 'controlDict') + `application     ${s.solver};

startFrom       startTime;
startTime       ${s.ctrlStart};
stopAt          endTime;
endTime         ${s.ctrlEnd};
deltaT          ${s.ctrlDt};

writeControl    timeStep;
writeInterval   ${s.ctrlWriteInterval};
purgeWrite      0;
writeFormat     ${s.ctrlWriteFormat};
writePrecision  6;
writeCompression off;
timeFormat      general;
timePrecision   6;
runTimeModifiable true;
adjustTimeStep  ${s.ctrlAdjustTs};
maxCo           ${s.ctrlMaxCo};

functions
{
    #includeIfPresent "<system>/caseInfo"
}
`;
}

// ─── system/fvSchemes ────────────────────────────────────────────────────────

export function genFvSchemes(s) {
  const isSteady = s.fvDdt === 'steadyState';
  return FOAM_HEADER('dictionary', 'system', 'fvSchemes') + `ddtSchemes
{
    default         ${s.fvDdt};
}

gradSchemes
{
    default         ${s.fvGrad};
    grad(U)         ${s.fvGrad};
}

divSchemes
{
    default         none;
    div(phi,U)      ${s.fvDivU};
    div(phi,k)      Gauss limitedLinear 1;
    div(phi,epsilon) Gauss limitedLinear 1;
    div(phi,omega)  Gauss limitedLinear 1;
    div(phi,T)      Gauss limitedLinear 1;
    div(phi,Yi_h)   Gauss limitedLinear 1;
    div((nuEff*dev2(T(grad(U))))) Gauss linear;
    div(((rho*nuEff)*dev2(T(grad(U))))) Gauss linear;
}

laplacianSchemes
{
    default         ${s.fvLap};
}

interpolationSchemes
{
    default         linear;
}

snGradSchemes
{
    default         corrected;
}
${isSteady ? `
wallDist
{
    method meshWave;
}` : ''}
`;
}

// ─── system/fvSolution ───────────────────────────────────────────────────────

export function genFvSolution(s) {
  const isSteady = s.fvDdt === 'steadyState';
  return FOAM_HEADER('dictionary', 'system', 'fvSolution') + `solvers
{
    p
    {
        solver          ${s.fvPSolver};
        smoother        GaussSeidel;
        agglomerator    faceAreaPair;
        mergeLevels     1;
        tolerance       1e-7;
        relTol          0.01;
        ${s.fvPSolver === 'GAMG' ? 'nCellsInCoarsestLevel 10;' : ''}
    }

    pFinal
    {
        $p;
        relTol          0;
    }

    p_rgh
    {
        $p;
    }

    p_rghFinal
    {
        $p;
        relTol          0;
    }

    "(U|k|epsilon|omega|T|Yi)"
    {
        solver          ${s.fvUSolver};
        smoother        symGaussSeidel;
        tolerance       1e-7;
        relTol          0.1;
    }

    "(U|k|epsilon|omega|T|Yi)Final"
    {
        $U;
        relTol          0;
    }
}

${isSteady ? `SIMPLE
{
    nNonOrthogonalCorrectors ${s.fvNOrtho};
    // Reference cell for closed domains (internal flow with no fixed-pressure BC).
    // OpenFOAM ignores these when a fixedValue pressure BC already anchors the field.
    pRefCell        0;
    pRefValue       0;
    residualControl
    {
        p               ${s.fvResidual};
        U               ${s.fvResidual};
        k               ${s.fvResidual};
        epsilon         ${s.fvResidual};
        omega           ${s.fvResidual};
    }
}

relaxationFactors
{
    fields  { p 0.3; p_rgh 0.3; }
    equations
    {
        U       0.7;
        k       0.7;
        epsilon 0.7;
        omega   0.7;
    }
}` : `PISO
{
    nCorrectors     ${s.fvNCorr};
    nNonOrthogonalCorrectors ${s.fvNOrtho};
}

PIMPLE
{
    nOuterCorrectors 1;
    nCorrectors      ${s.fvNCorr};
    nNonOrthogonalCorrectors ${s.fvNOrtho};
    residualControl
    {
        p           ${s.fvResidual};
        U           ${s.fvResidual};
    }
}
`}
`;
}

// ─── Patch type resolution ────────────────────────────────────────────────────

/**
 * Determine the effective OpenFOAM patch type for a patch entry.
 *
 * Priority:
 *  1. `patch.patchType` if the user explicitly chose something other than the
 *     generic default 'patch' (e.g. 'wall', 'symmetry', 'cyclic', …).
 *  2. Name-based inference: common keywords in the patch name map to
 *     the matching OpenFOAM boundary type.
 *  3. Fallback: 'patch'.
 *
 * This prevents the common mistake where a patch named "wall" keeps the
 * dropdown default of "patch", causing blockMesh to error with
 * "Patch type for patch <name> must be wall".
 */
function _resolvePatchType(patch) {
  // User's explicit choice takes priority when it is not the generic default
  if (patch.patchType && patch.patchType !== 'patch') return patch.patchType;
  // Name-based inference (case-insensitive)
  const n = (patch.patchName || '').toLowerCase();
  if (/wall|body|blade|hull/.test(n))  return 'wall';
  if (/symmet/.test(n))                return 'symmetry';
  if (/symmetry_plane|symmetryplane/.test(n)) return 'symmetryPlane';
  if (/empty/.test(n))                 return 'empty';
  if (/wedge/.test(n))                 return 'wedge';
  if (/cyclic/.test(n))                return 'cyclic';
  return 'patch';
}

// ─── system/blockMeshDict ────────────────────────────────────────────────────

/**
 * The 6 faces of the hex block, in canonical order.
 * Vertex indices correspond to the 8 vertices defined in genBlockMeshDict.
 */
const _BM_FACES = [
  { dir: 'xMin', verts: '0 4 7 3', defType: 'patch' },
  { dir: 'xMax', verts: '1 2 6 5', defType: 'patch' },
  { dir: 'yMin', verts: '0 1 5 4', defType: 'wall'  },
  { dir: 'yMax', verts: '3 7 6 2', defType: 'wall'  },
  { dir: 'zMin', verts: '0 3 2 1', defType: 'patch' },
  { dir: 'zMax', verts: '4 5 6 7', defType: 'patch' },
];

/**
 * Assign user-defined patches to the 6 block faces using name/type heuristics.
 * ALL 6 faces are always assigned — any face not claimed by a specific patch
 * is absorbed by wall patches (or the last patch as a catch-all), so blockMesh
 * never produces a bare "defaultFaces" entry.
 * Returns the boundary (...) section content string.
 */
function _blockMeshBoundarySection(patches) {
  if (!patches.length) {
    return _BM_FACES.map(f =>
      `    ${f.dir} { type ${f.defType}; faces ((${f.verts})); }`
    ).join('\n');
  }

  // ── Step 1: assign one "primary" face per patch by classification ─────────
  // Inlets  → xMin (0) or zMin (4)
  // Outlets → xMax (1) or zMax (5)
  // Symmetry/Empty → zMin (4), zMax (5), yMin (2), yMax (3)
  // Walls / unclassified → fill what remains in pass 2
  const faceOwner = new Array(6).fill(null); // faceIdx → patch

  const claimFace = (patch, preferred) => {
    for (const fi of preferred) {
      if (!faceOwner[fi]) { faceOwner[fi] = patch; return true; }
    }
    return false;
  };

  const inlets  = patches.filter(p => /inlet|inflow|entry/i.test(p.patchName));
  const outlets = patches.filter(p => /outlet|outflow|exit/i.test(p.patchName));
  const symm    = patches.filter(p => {
    const t = _resolvePatchType(p);
    return t === 'symmetry' || t === 'symmetryPlane' || t === 'empty' || t === 'wedge';
  });
  const walls   = patches.filter(p => _resolvePatchType(p) === 'wall');
  const other   = patches.filter(p =>
    !inlets.includes(p) && !outlets.includes(p) &&
    !symm.includes(p)   && !walls.includes(p));

  inlets .forEach(p => claimFace(p, [0, 4, 2, 3, 1, 5]));
  outlets.forEach(p => claimFace(p, [1, 5, 2, 3, 0, 4]));
  symm   .forEach(p => claimFace(p, [4, 5, 2, 3, 0, 1]));
  other  .forEach(p => claimFace(p, [0, 1, 2, 3, 4, 5]));
  walls  .forEach(p => claimFace(p, [2, 3, 0, 1, 4, 5]));

  // ── Step 2: ALL remaining unassigned faces → wall patches (catch-all) ────
  // This prevents blockMesh from creating a bare "defaultFaces" entry.
  const catchAll = walls[0] ?? other[0] ?? patches[patches.length - 1];
  faceOwner.forEach((owner, fi) => {
    if (!owner) faceOwner[fi] = catchAll;
  });

  // ── Step 3: aggregate face vertex lists per patch ─────────────────────────
  const patchFaces = new Map(patches.map(p => [p.patchName, { patch: p, verts: [] }]));
  faceOwner.forEach((p, fi) => {
    patchFaces.get(p.patchName).verts.push(_BM_FACES[fi].verts);
  });

  return [...patchFaces.values()].map(({ patch, verts }) => {
    const type = _resolvePatchType(patch);
    if (!verts.length) return '';   // filtered out below
    const fStr = verts.map(v => `(${v})`).join(' ');
    return `    ${patch.patchName} { type ${type}; faces (${fStr}); }`;
  }).filter(Boolean).join('\n');
}

export function genBlockMeshDict(s, patches = []) {
  return FOAM_HEADER('dictionary', 'system', 'blockMeshDict') + `scale 1;

vertices
(
    (${s.bmXmin} ${s.bmYmin} ${s.bmZmin})  // 0
    (${s.bmXmax} ${s.bmYmin} ${s.bmZmin})  // 1
    (${s.bmXmax} ${s.bmYmax} ${s.bmZmin})  // 2
    (${s.bmXmin} ${s.bmYmax} ${s.bmZmin})  // 3
    (${s.bmXmin} ${s.bmYmin} ${s.bmZmax})  // 4
    (${s.bmXmax} ${s.bmYmin} ${s.bmZmax})  // 5
    (${s.bmXmax} ${s.bmYmax} ${s.bmZmax})  // 6
    (${s.bmXmin} ${s.bmYmax} ${s.bmZmax})  // 7
);

blocks
(
    hex (0 1 2 3 4 5 6 7) (${s.bmNx} ${s.bmNy} ${s.bmNz}) simpleGrading (${s.bmGx} ${s.bmGy} ${s.bmGz})
);

edges ();

// Ensure any face not explicitly listed in boundary{} becomes type patch
// (not empty). This is required for snappyHexMesh which needs a fully 3D mesh.
defaultPatch
{
    name defaultFaces;
    type patch;
}

boundary
(
${_blockMeshBoundarySection(patches)}
);
`;
}

// ─── constant/polyMesh/boundary ──────────────────────────────────────────────

/**
 * Placeholder boundary file for constant/polyMesh/boundary.
 * nFaces/startFace are set to 0; they will be overwritten by blockMesh or
 * snappyHexMesh at runtime. Pre-creating this file lets solvers read the
 * patch list before the mesh is generated.
 */
export function genBoundary(patches) {
  const entries = patches.length
    ? patches.map(p => `    ${p.patchName}
    {
        type            ${_resolvePatchType(p)};
        nFaces          0;
        startFace       0;
    }`).join('\n')
    : _BM_FACES.map(f => `    ${f.dir}
    {
        type            ${f.defType};
        nFaces          0;
        startFace       0;
    }`).join('\n');

  const count = patches.length || _BM_FACES.length;
  return FOAM_HEADER('polyBoundaryMesh', 'constant/polyMesh', 'boundary') + `${count}
(
${entries}
)

// ************************************************************************* //
`;
}

// ─── system/snappyHexMeshDict ────────────────────────────────────────────────

export function genSnappyHexMeshDict(s, stlName, patches) {
  const surfFile = stlName || 'geometry.stl';
  // surfKey: ASCII-safe identifier used as the internal geometry name.
  // Non-ASCII chars (e.g. Japanese) are replaced with underscores so
  // OpenFOAM's dictionary parser can use it as an unquoted identifier.
  const surfKey = (surfFile.replace(/\.stl$/i, '').replace(/[^\w]/g, '_').replace(/^_+|_+$/, '') || 'geometry');
  // Quote the filename in the geometry{} block so non-ASCII and spaces are safe.
  const surfFileRef = `"${surfFile}"`;

  // locationInMesh priority:
  //  1. User-supplied values from the mesh tab (explicit override)
  //  2. Centre of the STL bounding box — inside a pipe/enclosed volume
  //  3. 5% from the blockMesh xMin edge — fallback when no STL is loaded
  let locX, locY, locZ;
  if (s.snappyLocX != null && String(s.snappyLocX).trim() !== '') {
    locX = +s.snappyLocX; locY = +s.snappyLocY; locZ = +s.snappyLocZ;
  } else if (s.stlBboxMinX != null && s.stlBboxMaxX != null) {
    // Centre of the STL bbox — typically inside a pipe or enclosed geometry
    locX = (+s.stlBboxMinX + +s.stlBboxMaxX) / 2;
    locY = (+s.stlBboxMinY + +s.stlBboxMaxY) / 2;
    locZ = (+s.stlBboxMinZ + +s.stlBboxMaxZ) / 2;
  } else {
    locX = +s.bmXmin + (+s.bmXmax - +s.bmXmin) * 0.05;
    locY = (+s.bmYmin + +s.bmYmax) / 2;
    locZ = (+s.bmZmin + +s.bmZmax) / 2;
  }

  const mergeTol = s.snappyMergeTol ?? 1e-6;

  // Patches written as individual STL files (set by generateCase via s._patchesWithGeo)
  const geoPatches   = (s._patchesWithGeo || []).filter(p => p.vertices?.length > 0);
  const usePatchSTLs = geoPatches.length > 0;

  // Wall patches get boundary layers; others get 0 layers (no entry needed)
  const wallPatches = (usePatchSTLs ? geoPatches : patches).filter(p => _resolvePatchType(p) === 'wall');
  const layersBlock = wallPatches.length > 0 && s.snappyLayers > 0
    ? wallPatches.map(p => `        ${p.patchName} { nSurfaceLayers ${s.snappyLayers}; }`).join('\n')
    : `        // no wall patches defined`;

  // ── geometry{} block ─────────────────────────────────────────────────────────
  let geometryBlock, refinementSurfacesBlock;
  if (usePatchSTLs) {
    // One STL file per patch — snappyHexMesh creates a named patch for each.
    geometryBlock = geoPatches.map(p => {
      const safeName = p.patchName.replace(/[^\w.-]/g, '_');
      return `    "${safeName}.stl"\n    {\n        type triSurfaceMesh;\n        name ${p.patchName};\n    }`;
    }).join('\n');

    refinementSurfacesBlock = geoPatches.map(p => {
      const pType = _resolvePatchType(p);
      return (
        `        ${p.patchName}\n        {\n` +
        `            level (${s.snappySurfMin} ${s.snappySurfMax});\n` +
        `            patchInfo { type ${pType}; }\n` +
        `        }`
      );
    }).join('\n');
  } else {
    // Fallback: single model.stl (no named patches).
    geometryBlock = `    ${surfFileRef}\n    {\n        type triSurfaceMesh;\n        name ${surfKey};\n    }`;
    refinementSurfacesBlock =
      `        ${surfKey}\n        {\n            level (${s.snappySurfMin} ${s.snappySurfMax});\n        }`;
  }

  const bool = v => v ? 'true' : 'false';

  return FOAM_HEADER('dictionary', 'system', 'snappyHexMeshDict') + `castellatedMesh ${bool(s.snappyDoCastellated ?? true)};
snap            ${bool(s.snappyDoSnap ?? true)};
addLayers       ${bool((s.snappyDoLayers ?? false) || s.snappyLayers > 0)};

// ── Geometry ──────────────────────────────────────────────────────────────────
geometry
{
${geometryBlock}
}

// ── Castellated mesh controls ─────────────────────────────────────────────────
castellatedMeshControls
{
    maxLocalCells           ${s.snappyMaxLocalCells        ?? 1000000};
    maxGlobalCells          ${s.snappyMaxGlobalCells       ?? 2000000};
    minRefinementCells      ${s.snappyMinRefineCells       ?? 10};
    maxLoadUnbalance        ${s.snappyMaxLoadUnbalance     ?? 0.10};
    nCellsBetweenLevels     ${s.snappyNCellsBetweenLevels  ?? 3};
    resolveFeatureAngle     ${s.snappyResolveAngle         ?? 30};
    allowFreeStandingZoneFaces ${bool(s.snappyAllowFreeStanding ?? true)};

    refinementSurfaces
    {
${refinementSurfacesBlock}
    }

    refinementRegions {}

    // Point strictly inside the background blockMesh, outside the STL geometry
    locationInMesh (${locX.toFixed(6)} ${locY.toFixed(6)} ${locZ.toFixed(6)});
}

// ── Snap controls ─────────────────────────────────────────────────────────────
snapControls
{
    nSmoothPatch            ${s.snappyNSmoothPatch          ?? 3};
    tolerance               ${s.snappySnapTol               ?? 2.0};
    nSolveIter              ${s.snappyNSolveIter            ?? 30};
    nRelaxIter              ${s.snappyNRelaxIter            ?? 5};
    nFeatureSnapIter        ${s.snappyNFeatureSnapIter      ?? 10};
    implicitFeatureSnap     ${bool(s.snappyImplicitFeatureSnap    ?? false)};
    explicitFeatureSnap     ${bool(s.snappyExplicitFeatureSnap    ?? true)};
    multiRegionFeatureSnap  ${bool(s.snappyMultiRegionFeatureSnap ?? false)};
}

// ── Add layers controls ───────────────────────────────────────────────────────
addLayersControls
{
    relativeSizes           ${bool(s.snappyRelativeSizes ?? true)};

    layers
    {
${layersBlock}
    }

    expansionRatio          ${s.snappyExpansion                 ?? 1.2};
    finalLayerThickness     ${s.snappyFinalLayerThickness       ?? 0.3};
    minThickness            ${s.snappyMinThickness              ?? 0.1};
    nGrow                   ${s.snappyNGrow                     ?? 0};
    featureAngle            ${s.snappyLayerFeatureAngle         ?? 60};
    nRelaxIter              ${s.snappyNRelaxIterLayers          ?? 5};
    nSmoothSurfaceNormals   ${s.snappyNSmoothSurfNormals        ?? 1};
    nSmoothNormals          ${s.snappyNSmoothNormals            ?? 3};
    nSmoothThickness        ${s.snappyNSmoothThickness          ?? 10};
    maxFaceThicknessRatio   ${s.snappyMaxFaceThicknessRatio     ?? 0.5};
    maxThicknessToMedialRatio ${s.snappyMaxThicknessToMedialRatio ?? 0.3};
    minMedianAxisAngle      ${s.snappyMinMedianAxisAngle        ?? 90};
    nBufferCellsNoExtrude   ${s.snappyNBufferCellsNoExtrude     ?? 0};
    nLayerIter              ${s.snappyNLayerIter                ?? 50};
}

// ── Mesh quality controls ─────────────────────────────────────────────────────
meshQualityControls
{
    maxNonOrtho             ${s.snappyMaxNonOrtho         ?? 65};
    maxBoundarySkewness     ${s.snappyMaxBoundarySkewness ?? 20};
    maxInternalSkewness     ${s.snappyMaxInternalSkewness ?? 4};
    maxConcave              ${s.snappyMaxConcave          ?? 80};
    minFlatness             ${s.snappyMinFlatness         ?? 0.5};
    minVol                  ${s.snappyMinVol              ?? 1e-13};
    minTetQuality           ${s.snappyMinTetQuality       ?? 1e-30};
    minArea                 ${s.snappyMinArea             ?? -1};
    minTwist                ${s.snappyMinTwist            ?? 0.05};
    minDeterminant          ${s.snappyMinDeterminant      ?? 0.001};
    minFaceWeight           ${s.snappyMinFaceWeight       ?? 0.05};
    minVolRatio             ${s.snappyMinVolRatio         ?? 0.01};
    minTriangleTwist        -1;
    nSmoothScale            ${s.snappyNSmoothScale        ?? 4};
    errorReduction          ${s.snappyErrorReduction      ?? 0.75};
}

debug           ${s.snappyDebug ?? 0};
mergeTolerance  ${mergeTol};
`;
}

// ─── system/decomposeParDict ──────────────────────────────────────────────────

export function genDecomposeParDict(s) {
  return FOAM_HEADER('dictionary', 'system', 'decomposeParDict') + `numberOfSubdomains ${s.decompN};
method          ${s.decompMethod};

${s.decompMethod === 'simple' ? `simpleCoeffs
{
    n           (2 2 1);
    delta       0.001;
}` : s.decompMethod === 'hierarchical' ? `hierarchicalCoeffs
{
    n           (2 2 1);
    delta       0.001;
    order       xyz;
}` : `scotchCoeffs
{
}`}
`;
}

// ─── constant/physicalProperties (icoFoam / newer OpenFOAM) ──────────────────

export function genPhysicalProperties(s) {
  return FOAM_HEADER('dictionary', 'constant', 'physicalProperties') + `viscosityModel  Newtonian;

nu              [0 2 -1 0 0 0 0] ${s.nu};
`;
}

// ─── constant/transportProperties ────────────────────────────────────────────

export function genTransportProperties(s) {
  return FOAM_HEADER('dictionary', 'constant', 'transportProperties') + `transportModel  Newtonian;

nu              [0 2 -1 0 0 0 0] ${s.nu};
`;
}

// ─── constant/turbulenceProperties ───────────────────────────────────────────

export function genTurbulenceProperties(s) {
  const isLaminar = s.turbulence === 'laminar' || s.simType === 'laminar';
  return FOAM_HEADER('dictionary', 'constant', 'turbulenceProperties') + `simulationType  ${isLaminar ? 'laminar' : s.simType};

${isLaminar ? '' : `${s.simType}
{
    turbulence      on;
    printCoeffs     on;
    model           ${s.turbulence};
}`}
`;
}

// ─── constant/g ──────────────────────────────────────────────────────────────

export function genGravity(s) {
  return FOAM_HEADER('uniformDimensionedVectorField', 'constant', 'g') + `dimensions  [0 1 -2 0 0 0 0];
value       (${s.gx} ${s.gy} ${s.gz});
`;
}

// ─── 0/ field helpers ────────────────────────────────────────────────────────

function formatStoredBC(patchName, bc) {
  const lines = Object.entries(bc)
    .map(([k, v]) => `        ${k.padEnd(20)} ${v};`)
    .join('\n');
  return `    ${patchName}\n    {\n${lines}\n    }`;
}

function defaultFaces() {
  return '    defaultFaces\n    {\n        type            zeroGradient;\n    }';
}

/**
 * Infer a default BC for a patch by name (and optionally patchType).
 * patchType from the boundary file takes precedence over name heuristics,
 * so snappyHexMesh patches like "model" (type wall) get wall functions.
 */
function inferBC(patchName, field, patchType = 'patch') {
  const n = patchName.toLowerCase();
  const isInlet    = n.includes('inlet')  || n.includes('inflow')  || n.includes('entry');
  const isOutlet   = n.includes('outlet') || n.includes('outflow') || n.includes('exit');
  // Accept wall either from explicit patchType or from name keywords
  const isWall     = patchType === 'wall' ||
                     n.includes('wall')   || n.includes('body')    || n.includes('blade')  || n.includes('hull');
  const isSym      = patchType === 'symmetry' || patchType === 'symmetryPlane' ||
                     n.includes('symm')   || n.includes('sym');
  const isEmpty    = patchType === 'empty' ||
                     n.includes('empty')  || n.includes('front')   || n.includes('back') || n === 'default';

  switch (field) {
    case 'U':
      if (isInlet)  return 'type            fixedValue;\n        value           uniform (0 0 0);';
      if (isOutlet) return 'type            zeroGradient;';
      if (isWall)   return 'type            noSlip;';
      if (isSym)    return 'type            symmetry;';
      if (isEmpty)  return 'type            empty;';
      return 'type            zeroGradient;';
    case 'p':
      if (isInlet)  return 'type            zeroGradient;';
      if (isOutlet) return 'type            fixedValue;\n        value           uniform 0;';
      if (isWall)   return 'type            zeroGradient;';
      if (isSym)    return 'type            symmetry;';
      if (isEmpty)  return 'type            empty;';
      return 'type            zeroGradient;';
    case 'p_rgh':
      if (isInlet)  return 'type            fixedFluxPressure;\n        rho             rho;\n        gradient        uniform 0;\n        value           uniform 0;';
      if (isOutlet) return 'type            fixedValue;\n        value           uniform 0;';
      if (isWall)   return 'type            fixedFluxPressure;\n        rho             rho;\n        gradient        uniform 0;\n        value           uniform 0;';
      if (isSym)    return 'type            symmetry;';
      if (isEmpty)  return 'type            empty;';
      return 'type            zeroGradient;';
    case 'k':
      if (isInlet)  return 'type            fixedValue;\n        value           uniform 1e-3;';
      if (isWall)   return 'type            kqRWallFunction;\n        value           uniform 0;';
      if (isSym)    return 'type            symmetry;';
      if (isEmpty)  return 'type            empty;';
      return 'type            zeroGradient;';
    case 'epsilon':
      if (isInlet)  return 'type            fixedValue;\n        value           uniform 1e-3;';
      if (isWall)   return 'type            epsilonWallFunction;\n        value           uniform 0;';
      if (isSym)    return 'type            symmetry;';
      if (isEmpty)  return 'type            empty;';
      return 'type            zeroGradient;';
    case 'omega':
      if (isInlet)  return 'type            fixedValue;\n        value           uniform 100;';
      if (isWall)   return 'type            omegaWallFunction;\n        value           uniform 0;';
      if (isSym)    return 'type            symmetry;';
      if (isEmpty)  return 'type            empty;';
      return 'type            zeroGradient;';
    case 'T':
      if (isInlet)  return 'type            fixedValue;\n        value           uniform 293.15;';
      if (isWall)   return 'type            zeroGradient;';
      if (isSym)    return 'type            symmetry;';
      if (isEmpty)  return 'type            empty;';
      return 'type            zeroGradient;';
    case 'nut':
      // nutkWallFunction is the standard high-Re wall function for nut
      if (isWall)   return 'type            nutkWallFunction;\n        value           uniform 0;';
      if (isInlet)  return 'type            calculated;\n        value           uniform 0;';
      if (isOutlet) return 'type            calculated;\n        value           uniform 0;';
      if (isSym)    return 'type            symmetry;';
      if (isEmpty)  return 'type            empty;';
      return 'type            calculated;\n        value           uniform 0;';
    case 'alphat':
      // alphatWallFunction for buoyant solvers (turbulent thermal diffusivity)
      if (isWall)   return 'type            compressible::alphatWallFunction;\n        Prt             0.85;\n        value           uniform 0;';
      if (isInlet)  return 'type            calculated;\n        value           uniform 0;';
      if (isOutlet) return 'type            calculated;\n        value           uniform 0;';
      if (isSym)    return 'type            symmetry;';
      if (isEmpty)  return 'type            empty;';
      return 'type            calculated;\n        value           uniform 0;';
    default:
      return 'type            zeroGradient;';
  }
}

/**
 * Public wrapper around inferBC for use in generators.js (patch injection).
 * Handles all known fields including nuTilda.
 */
export function inferPatchBC(patchName, field, patchType = 'patch') {
  if (field === 'nuTilda') {
    const n = patchName.toLowerCase();
    const isWall  = patchType === 'wall'  || /wall|body|blade|hull/.test(n);
    const isInlet = /inlet|inflow|entry/.test(n);
    const isSym   = patchType === 'symmetry' || patchType === 'symmetryPlane' || /symm/.test(n);
    const isEmpty = patchType === 'empty' || /empty/.test(n);
    if (isInlet) return 'type            fixedValue;\n        value           uniform 5e-5;';
    if (isWall)  return 'type            fixedValue;\n        value           uniform 0;';
    if (isSym)   return 'type            symmetry;';
    if (isEmpty) return 'type            empty;';
    return 'type            zeroGradient;';
  }
  return inferBC(patchName, field, patchType);
}

function buildPatchBlocks(patches, bcData, field) {
  if (!patches.length) return defaultFaces();
  return patches.map(p => {
    const stored = bcData?.[p.patchName]?.[field];
    // Only use the stored BC when the user has explicitly configured a type.
    // An empty object ({}) or a missing entry must fall through to inferBC so
    // that the patch gets correct defaults (e.g. noSlip for walls) instead of
    // an empty or mis-typed boundary block.
    if (stored?.type) return formatStoredBC(p.patchName, stored);
    return `    ${p.patchName}\n    {\n        ${inferBC(p.patchName, field, p.patchType)}\n    }`;
  }).join('\n');
}

// ─── 0/U ─────────────────────────────────────────────────────────────────────

export function genU(patches, bcData) {
  return FOAM_HEADER('volVectorField', '0', 'U') + `dimensions      [0 1 -1 0 0 0 0];
internalField   uniform (0 0 0);

boundaryField
{
${buildPatchBlocks(patches, bcData, 'U')}
}
`;
}

// ─── 0/p ─────────────────────────────────────────────────────────────────────

export function genP(patches, bcData) {
  return FOAM_HEADER('volScalarField', '0', 'p') + `dimensions      [0 2 -2 0 0 0 0];
internalField   uniform 0;

boundaryField
{
${buildPatchBlocks(patches, bcData, 'p')}
}
`;
}

// ─── 0/p_rgh ──────────────────────────────────────────────────────────────────

export function genPRgh(patches, bcData) {
  return FOAM_HEADER('volScalarField', '0', 'p_rgh') + `dimensions      [1 -1 -2 0 0 0 0];
internalField   uniform 0;

boundaryField
{
${buildPatchBlocks(patches, bcData, 'p_rgh')}
}
`;
}

// ─── 0/k ─────────────────────────────────────────────────────────────────────

export function genK(patches, bcData) {
  return FOAM_HEADER('volScalarField', '0', 'k') + `dimensions      [0 2 -2 0 0 0 0];
internalField   uniform 1e-3;

boundaryField
{
${buildPatchBlocks(patches, bcData, 'k')}
}
`;
}

// ─── 0/epsilon ────────────────────────────────────────────────────────────────

export function genEpsilon(patches, bcData) {
  return FOAM_HEADER('volScalarField', '0', 'epsilon') + `dimensions      [0 2 -3 0 0 0 0];
internalField   uniform 1e-3;

boundaryField
{
${buildPatchBlocks(patches, bcData, 'epsilon')}
}
`;
}

// ─── 0/omega ──────────────────────────────────────────────────────────────────

export function genOmega(patches, bcData) {
  return FOAM_HEADER('volScalarField', '0', 'omega') + `dimensions      [0 0 -1 0 0 0 0];
internalField   uniform 100;

boundaryField
{
${buildPatchBlocks(patches, bcData, 'omega')}
}
`;
}

// ─── 0/nut ────────────────────────────────────────────────────────────────────

export function genNut(patches, bcData) {
  return FOAM_HEADER('volScalarField', '0', 'nut') + `dimensions      [0 2 -1 0 0 0 0];
internalField   uniform 0;

boundaryField
{
${buildPatchBlocks(patches, bcData, 'nut')}
}
`;
}

// ─── 0/alphat (buoyant solvers) ───────────────────────────────────────────────

export function genAlphat(patches, bcData) {
  return FOAM_HEADER('volScalarField', '0', 'alphat') + `dimensions      [1 -1 -1 0 0 0 0];
internalField   uniform 0;

boundaryField
{
${buildPatchBlocks(patches, bcData, 'alphat')}
}
`;
}

// ─── 0/T ──────────────────────────────────────────────────────────────────────

export function genT(patches, bcData, TRef = 293.15) {
  // Patch-level override for inlet T using TRef
  const blocks = !patches.length ? defaultFaces() : patches.map(p => {
    const stored = bcData?.[p.patchName]?.T;
    if (stored?.type) return formatStoredBC(p.patchName, stored);
    const n = p.patchName.toLowerCase();
    const isInlet = n.includes('inlet') || n.includes('inflow') || n.includes('entry');
    const isWall  = n.includes('wall')  || n.includes('body')   || n.includes('blade');
    const isSym   = n.includes('symm')  || n.includes('sym');
    const isEmpty = n.includes('empty') || n.includes('front')  || n.includes('back') || n === 'default';
    const type = isInlet ? `fixedValue;\n        value           uniform ${TRef};`
               : isWall  ? 'zeroGradient;'
               : isSym   ? 'symmetry;'
               : isEmpty ? 'empty;'
               : 'zeroGradient;';
    return `    ${p.patchName}\n    {\n        type            ${type}\n    }`;
  }).join('\n');

  return FOAM_HEADER('volScalarField', '0', 'T') + `dimensions      [0 0 0 1 0 0 0];
internalField   uniform ${TRef};

boundaryField
{
${blocks}
}
`;
}

// ─── constant/thermophysicalProperties ───────────────────────────────────────

export function genThermophysicalProperties(s) {
  const isReacting = s.solver.toLowerCase().includes('react') || s.solver.toLowerCase().includes('fire');
  if (isReacting) {
    return FOAM_HEADER('dictionary', 'constant', 'thermophysicalProperties') + `thermoType
{
    type            hePsiThermo;
    mixture         reactingMixture;
    transport       sutherland;
    thermo          janaf;
    energy          sensibleEnthalpy;
    equationOfState perfectGas;
    specie          specie;
}

inertSpecie     N2;

chemistryReader foamChemistryReader;
foamChemistryFile "$FOAM_CASE/constant/reactions";
`;
  }
  return FOAM_HEADER('dictionary', 'constant', 'thermophysicalProperties') + `thermoType
{
    type            heRhoThermo;
    mixture         pureMixture;
    transport       const;
    thermo          hConst;
    equationOfState perfectGas;
    specie          specie;
    energy          sensibleEnthalpy;
}

mixture
{
    specie
    {
        molWeight   28.9;
    }
    thermodynamics
    {
        Cp          ${s.Cp};
        Hf          0;
    }
    transport
    {
        mu          ${(s.rho * s.nu).toExponential(4)};
        Pr          ${((s.rho * s.nu * s.Cp) / s.lambda).toFixed(4)};
    }
}
`;
}

// ─── constant/chemistryProperties ────────────────────────────────────────────

export function genChemistryProperties(combustionModel, odeType) {
  return FOAM_HEADER('dictionary', 'constant', 'chemistryProperties') + `chemistryType
{
    solver          ${odeType || 'seulex'};
    method          standard;
}

chemistry       on;

initialChemicalTimeStep 1e-7;

EulerImplicitCoeffs
{
    cTauChem        0.001;
    equilibriumRateCoeffs
    {
        equilibriumConstant equilibriumConstant;
    }
}

odeCoeffs
{
    solver          ${odeType || 'seulex'};
    absTol          1e-8;
    relTol          1e-1;
}
`;
}

// ─── constant/reactions (sample CH4/Air) ─────────────────────────────────────

export function genReactionsFile(species, reactions) {
  const specList = species.join('\n');
  const reacBlocks = reactions.map((r, i) => {
    return `    Reaction${i + 1}
    {
        type        irreversibleArrheniusReaction;
        reaction    "${r.equation}";
        A           ${r.A || 5.12e16};
        beta        ${r.beta || 0};
        Ta          ${r.Ta || 24358};
    }`;
  }).join('\n\n');

  return FOAM_HEADER('dictionary', 'constant', 'reactions') + `species
(
${specList}
);

reactions
{
${reacBlocks}
}
`;
}

// ─── Preset: simple CH4/Air one-step ─────────────────────────────────────────

export const CH4_AIR_SPECIES = ['CH4', 'O2', 'CO2', 'H2O', 'N2'];

export const CH4_AIR_REACTIONS = [
  {
    equation: 'CH4 + 2O2 = CO2 + 2H2O',
    A: 5.12e16, beta: 0, Ta: 24358,
    description: 'CH4 一段燃焼 (全体反応)',
  },
];
