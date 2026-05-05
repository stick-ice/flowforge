/**
 * generators.js — orchestrates writing of OpenFOAM case files
 */

import {
  genControlDict, genFvSchemes, genFvSolution,
  genBlockMeshDict, genSnappyHexMeshDict, genDecomposeParDict,
  genBoundary,
  genPhysicalProperties, genTransportProperties, genTurbulenceProperties, genGravity,
  genThermophysicalProperties, genChemistryProperties, genReactionsFile,
  genU, genP, genPRgh, genK, genEpsilon, genOmega, genNut, genAlphat, genT,
} from './templates.js';

/**
 * Fallback patches for blockMesh cases where the user hasn't defined any.
 * Names match the 6 default block faces so 0/ files align with the mesh.
 */
const BM_DEFAULT_PATCHES = [
  { patchName: 'xMin', patchType: 'patch' },
  { patchName: 'xMax', patchType: 'patch' },
  { patchName: 'yMin', patchType: 'wall'  },
  { patchName: 'yMax', patchType: 'wall'  },
  { patchName: 'zMin', patchType: 'patch' },
  { patchName: 'zMax', patchType: 'patch' },
];

const pj = (...args) => window.electron.pathJoin(...args);

export async function generateCase(caseDir, settings, patches, bc, species, reactions, stlBbox, stlPath) {
  const write = async (filePath, content) => {
    const r = await window.electron.writeFile(filePath, content);
    if (!r.success) throw new Error(`Write failed: ${filePath} — ${r.error}`);
    console.log(`  ✓ ${filePath}`);
  };

  const s  = { ...settings };
  const ps = patches.filter(p => p.patchName);

  // Effective patch list for 0/ files and boundary:
  //  - User-defined patches when available (any mesh type)
  //  - Default blockMesh face names when no user patches exist and using blockMesh
  //  - Empty list for snappyHexMesh without user patches (snappyHexMesh defines its own)
  const basePatch = ps.length > 0
    ? ps
    : s.meshType === 'blockMesh' ? BM_DEFAULT_PATCHES : [];

  // Also include any patches the user configured in the BC editor that are not
  // already in state.patches (e.g. configured before an STL re-import, or for
  // blockMesh background-face patches named separately from the STL solids).
  const basePatchNames = new Set(basePatch.map(p => p.patchName));
  const bcOnlyPatches  = Object.keys(bc)
    .filter(name => name && !basePatchNames.has(name))
    .map(name => ({ patchName: name, patchType: 'patch' }));

  const effectivePatches = [...basePatch, ...bcOnlyPatches];

  // Note: stlBbox override was removed here.
  // The STL viewer pre-fills the mesh UI inputs (via _fillBlockMeshUI), and
  // collectSettingsFromUI() reads them back into settings before this call.
  // Overriding again here would silently discard any manual edits the user made.

  await window.electron.mkdir(await pj(caseDir, '0'));
  await window.electron.mkdir(await pj(caseDir, 'constant', 'polyMesh'));
  await window.electron.mkdir(await pj(caseDir, 'system'));

  // ── constant/triSurface/ — copy STL + write per-patch STLs ──────────────
  if (s.meshType === 'snappyHexMesh' && stlPath) {
    const triSurfDir = await pj(caseDir, 'constant', 'triSurface');
    await window.electron.mkdir(triSurfDir);

    // Always keep a full-model copy for fallback / locationInMesh reference.
    s.stlBasename = 'model.stl';
    const dst = await pj(triSurfDir, 'model.stl');
    const copyR = await window.electron.copyFile(stlPath, dst);
    if (!copyR.success) throw new Error(`STLコピー失敗: ${stlPath} → ${dst} — ${copyR.error}`);
    console.log(`  ✓ STLコピー: ${dst}`);

    // Write one ASCII STL file per patch so snappyHexMesh creates named patches.
    // Only patches with stored vertex data (Float32Array) are written.
    const patchesWithGeo = ps.filter(p => p.vertices?.length > 0);
    for (const p of patchesWithGeo) {
      const safeName = p.patchName.replace(/[^\w.-]/g, '_');
      const patchDst = await pj(triSurfDir, `${safeName}.stl`);
      await write(patchDst, _genPatchSTL(p.patchName, p.vertices));
    }
    // Expose the list so genSnappyHexMeshDict can reference them.
    s._patchesWithGeo = patchesWithGeo;
  }

  // ── system/ ──────────────────────────────────────────────────────────────
  await write(await pj(caseDir, 'system', 'controlDict'),      genControlDict(s));
  await write(await pj(caseDir, 'system', 'fvSchemes'),        genFvSchemes(s));
  await write(await pj(caseDir, 'system', 'fvSolution'),       genFvSolution(s));
  await write(await pj(caseDir, 'system', 'decomposeParDict'), genDecomposeParDict(s));
  await write(await pj(caseDir, 'system', 'blockMeshDict'),
    genBlockMeshDict(s, ps));  // ps so user patch names appear in boundary section

  if (s.meshType === 'snappyHexMesh') {
    const stlName = s.stlBasename || 'model.stl';
    // Inject full STL bbox into settings for locationInMesh auto-calculation.
    // Both min and max are needed so genSnappyHexMeshDict can pick the bbox center.
    if (stlBbox) {
      s.stlBboxMinX = stlBbox.min.x; s.stlBboxMinY = stlBbox.min.y; s.stlBboxMinZ = stlBbox.min.z;
      s.stlBboxMaxX = stlBbox.max.x; s.stlBboxMaxY = stlBbox.max.y; s.stlBboxMaxZ = stlBbox.max.z;
    }
    await write(await pj(caseDir, 'system', 'snappyHexMeshDict'),
      genSnappyHexMeshDict(s, stlName, ps));
  }

  // ── constant/polyMesh/boundary ───────────────────────────────────────────
  // Pre-create boundary file so 0/ fields and utilities can read patch names
  // before the mesh tools run.  nFaces/startFace are placeholders (= 0);
  // blockMesh / snappyHexMesh will overwrite them with real values.
  await write(await pj(caseDir, 'constant', 'polyMesh', 'boundary'),
    genBoundary(effectivePatches));

  // ── constant/ ────────────────────────────────────────────────────────────
  // Solver classification ─────────────────────────────────────────────────────
  // isIcoFoam   : laminar incompressible (icoFoam) — uses physicalProperties,
  //               no turbulenceProperties, no turbulence 0/ fields.
  // isCompressible: rho*/buoyant*/reacting/fireFoam — uses thermophysicalProperties,
  //               skips transportProperties.
  // Everything else (simpleFoam, pisoFoam, pimpleFoam, interFoam …):
  //               transportProperties + turbulenceProperties.
  const isIcoFoam    = s.solver === 'icoFoam';
  const isReacting   = s.solver.toLowerCase().includes('react') ||
                       s.solver.toLowerCase().includes('fire');
  const needsGravity = ['buoyantSimpleFoam','buoyantPimpleFoam','fireFoam','reactingFoam'].includes(s.solver);
  const needsThermo  = isReacting || s.solver.includes('rho') || needsGravity;
  const isBuoyant    = ['buoyantSimpleFoam','buoyantPimpleFoam'].includes(s.solver);
  const isCompressible = s.solver.startsWith('rho') || needsThermo;

  if (isIcoFoam) {
    // icoFoam: physicalProperties のみ（turbulenceProperties は不要）
    await write(await pj(caseDir, 'constant', 'physicalProperties'),
      genPhysicalProperties(s));
  } else if (!isCompressible) {
    // simpleFoam / pisoFoam / pimpleFoam など非圧縮性乱流ソルバー
    await write(await pj(caseDir, 'constant', 'transportProperties'),
      genTransportProperties(s));
    await write(await pj(caseDir, 'constant', 'turbulenceProperties'),
      genTurbulenceProperties(s));
  } else {
    // 圧縮性・浮力・反応ソルバー: turbulenceProperties は必要
    await write(await pj(caseDir, 'constant', 'turbulenceProperties'),
      genTurbulenceProperties(s));
  }

  if (needsGravity) {
    await write(await pj(caseDir, 'constant', 'g'), genGravity(s));
  }
  if (needsThermo) {
    await write(await pj(caseDir, 'constant', 'thermophysicalProperties'),
      genThermophysicalProperties(s));
  }
  if (isReacting) {
    await write(await pj(caseDir, 'constant', 'chemistryProperties'),
      genChemistryProperties(s.chemCombustion, s.chemODE));
    if (species.length > 0 || reactions.length > 0) {
      await write(await pj(caseDir, 'constant', 'reactions'),
        genReactionsFile(species, reactions));
    }
  }

  // ── 0/ ───────────────────────────────────────────────────────────────────
  await _write0Fields(caseDir, s, effectivePatches, bc, { isIcoFoam, isBuoyant, needsThermo, isReacting });

  // ── .foam marker file ─────────────────────────────────────────────────────
  const caseName = caseDir.split('/').pop() || 'case';
  await write(await pj(caseDir, `${caseName}.foam`), '');

  return { success: true, filesWritten: true };
}

function genNuTilda(patches, bcData) {
  const FOAM_HEADER = `/*--------------------------------*- C++ -*----------------------------------*\\
  =========                 |
  \\\\      /  F ield         | OpenFOAM: The Open Source CFD Toolbox
\\*---------------------------------------------------------------------------*/
FoamFile
{
    format      ascii;
    class       volScalarField;
    location    "0";
    object      nuTilda;
}
// * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * //\n\n`;

  const patchBlocks = patches.map(p => {
    const stored = bcData?.[p.patchName]?.nuTilda;
    if (stored?.type) return formatStoredBC(p.patchName, stored);
    const name = p.patchName.toLowerCase();
    const type = name.includes('inlet')    ? 'fixedValue;\n        value           uniform 5e-5;'
               : name.includes('wall')     ? 'fixedValue;\n        value           uniform 0;'
               : name.includes('symmetry') ? 'symmetry;'
               : name.includes('empty')    ? 'empty;'
               : 'zeroGradient;';
    return `    ${p.patchName}\n    {\n        type            ${type}\n    }`;
  }).join('\n');

  return FOAM_HEADER + `dimensions      [0 2 -1 0 0 0 0];\ninternalField   uniform 5e-5;\n\nboundaryField\n{\n${patchBlocks || defaultFaces()}\n}\n`;
}

function formatStoredBC(patchName, bc) {
  const lines = Object.entries(bc)
    .map(([k, v]) => `        ${k.padEnd(20)} ${v};`)
    .join('\n');
  return `    ${patchName}\n    {\n${lines}\n    }`;
}

function defaultFaces() {
  return '    defaultFaces\n    {\n        type            zeroGradient;\n    }';
}

// ── 0/ field writer (shared by generateCase and regenBCFilesAfterSnappy) ─────

async function _write0Fields(caseDir, s, patches, bc, flags = {}) {
  // Always write to the "0" folder — OpenFOAM initial-condition files.
  // FoamFile location is hardcoded "0" in every template to match this directory.
  const zeroDir = await pj(caseDir, '0');
  await window.electron.mkdir(zeroDir);   // no-op if already exists

  const write = async (fp, c) => {
    const r = await window.electron.writeFile(fp, c);
    if (!r.success) throw new Error(`Write failed: ${fp} — ${r.error}`);
  };

  const isIcoFoam       = flags.isIcoFoam   ?? (s.solver === 'icoFoam');
  const isReacting      = flags.isReacting  ?? (s.solver.toLowerCase().includes('react') || s.solver.toLowerCase().includes('fire'));
  const needsGravity    = flags.needsGravity ?? ['buoyantSimpleFoam','buoyantPimpleFoam','fireFoam','reactingFoam'].includes(s.solver);
  const needsThermo     = flags.needsThermo  ?? (isReacting || s.solver.includes('rho') || needsGravity);
  const isBuoyant       = flags.isBuoyant    ?? ['buoyantSimpleFoam','buoyantPimpleFoam'].includes(s.solver);
  // icoFoam は常にラミナー。それ以外は settings の turbulence/simType で判定。
  const needsTurbFields = !isIcoFoam && s.turbulence !== 'laminar' && s.simType !== 'laminar';

  await write(await pj(caseDir, '0', 'U'), genU(patches, bc));
  await write(await pj(caseDir, '0', 'p'), genP(patches, bc));

  if (isBuoyant) {
    await write(await pj(caseDir, '0', 'p_rgh'), genPRgh(patches, bc));
  }
  if (needsTurbFields) {
    await write(await pj(caseDir, '0', 'nut'), genNut(patches, bc));
    if (['kEpsilon','realizableKE','LRR','kOmegaSST','kOmega'].includes(s.turbulence)) {
      await write(await pj(caseDir, '0', 'k'), genK(patches, bc));
    }
    if (['kEpsilon','realizableKE','LRR'].includes(s.turbulence)) {
      await write(await pj(caseDir, '0', 'epsilon'), genEpsilon(patches, bc));
    } else if (s.turbulence === 'kOmegaSST' || s.turbulence === 'kOmega') {
      await write(await pj(caseDir, '0', 'omega'), genOmega(patches, bc));
    } else if (s.turbulence === 'SpalartAllmaras') {
      await write(await pj(caseDir, '0', 'nuTilda'), genNuTilda(patches, bc));
    }
  }
  if ((isBuoyant || needsThermo) && needsTurbFields) {
    await write(await pj(caseDir, '0', 'alphat'), genAlphat(patches, bc));
  }
  if (needsThermo || isReacting) {
    await write(await pj(caseDir, '0', 'T'), genT(patches, bc, s.TRef));
  }
}

// ── Post-blockMesh boundary fixup ────────────────────────────────────────────

/**
 * After blockMesh runs, read constant/polyMesh/boundary and ensure that any
 * patch with `type empty` is changed to `type patch`.
 *
 * Motivation: snappyHexMesh requires a fully 3D background mesh. blockMesh can
 * sometimes produce `type empty` for the defaultFaces catch-all patch (or for
 * 2D patch configurations), which snappy rejects. Converting them to `patch`
 * is always safe before running snappy.
 */
export async function fixBlockMeshBoundary(caseDir) {
  const boundaryPath = await pj(caseDir, 'constant', 'polyMesh', 'boundary');
  const r = await window.electron.readFile(boundaryPath);
  if (!r.success) return; // blockMesh hasn't run or path wrong — skip silently

  // Replace every `type  empty;` occurrence (with any spacing) with `type patch;`
  const fixed = r.content.replace(/\btype\s+empty\s*;/g, 'type            patch;');
  if (fixed === r.content) return; // nothing to fix

  const w = await window.electron.writeFile(boundaryPath, fixed);
  if (w.success) {
    console.log('[blockMesh] boundary: type empty → type patch');
  }
}

// ── Parse constant/polyMesh/boundary ─────────────────────────────────────────

/**
 * Extract patch names and types from an OpenFOAM boundary file string.
 * Handles the format written by blockMesh and snappyHexMesh.
 */
function parseBoundaryPatches(content) {
  const patches = [];
  // Match blocks that contain nFaces (skips FoamFile header block)
  const blockRe = /\b(\w[\w.]*)\s*\n\s*\{([^{}]*)\}/g;
  let m;
  while ((m = blockRe.exec(content)) !== null) {
    const name = m[1];
    const body = m[2];
    if (name === 'FoamFile' || !/nFaces/.test(body)) continue;
    const typeMatch = /\btype\s+(\w+);/.exec(body);
    if (typeMatch) patches.push({ patchName: name, patchType: typeMatch[1] });
  }
  return patches;
}

// ── BC regeneration after snappyHexMesh ──────────────────────────────────────

/**
 * After snappyHexMesh runs, completely regenerate ALL 0/ field files to match
 * the new mesh topology.
 *
 * Why full regeneration instead of incremental patching:
 *   - snappyHexMesh can add, rename, or remove patches relative to the
 *     blockMesh background mesh.  Old patch entries left in 0/ files cause
 *     OpenFOAM to error with "patch size mismatch" or "cannot find patchField".
 *   - internalField must be reset to a mesh-agnostic uniform value because the
 *     cell count changes; a stale non-uniform field from a previous run would
 *     be read as the wrong size by the new mesh.
 *
 * User-configured BCs (from state.bc) are fully preserved: _write0Fields
 * consults the bc map for every patch and falls back to inferBC only when
 * no explicit setting was saved.
 */
export async function regenBCFilesAfterSnappy(caseDir, settings, bc, userPatches = []) {
  const boundaryPath = await pj(caseDir, 'constant', 'polyMesh', 'boundary');
  const r = await window.electron.readFile(boundaryPath);
  if (!r.success) throw new Error(`boundary ファイル読み込み失敗: ${r.error}`);

  const meshPatches = parseBoundaryPatches(r.content);
  if (!meshPatches.length) throw new Error('boundary ファイルにパッチが見つかりません');

  console.log('[snappy] 検出したパッチ:',
    meshPatches.map(p => `${p.patchName}(${p.patchType})`).join(', '));

  // Resolve BC map: exact match first, then name/type fallback for legacy sessions.
  const resolvedBc = _resolveBcForMeshPatches(meshPatches, bc, userPatches);

  await _write0Fields(caseDir, { ...settings }, meshPatches, resolvedBc);
  console.log(`[snappy] 0/ファイル再生成完了 — ${meshPatches.length}パッチ`);
}

/**
 * Build an enhanced BC map that fills gaps when mesh patch names don't exactly
 * match the user's configured names (e.g., old sessions before per-patch STLs).
 * Priority: 1) exact name  2) case-insensitive name  3) sole patch of same type
 */
function _resolveBcForMeshPatches(meshPatches, bc, userPatches) {
  const resolved = { ...bc };
  for (const mp of meshPatches) {
    if (resolved[mp.patchName]) continue;

    // 1. Case-insensitive name match
    const ciMatch = userPatches.find(
      up => up.patchName.toLowerCase() === mp.patchName.toLowerCase() && bc[up.patchName]
    );
    if (ciMatch) {
      resolved[mp.patchName] = bc[ciMatch.patchName];
      console.log(`[snappy] BC引継ぎ (名前): ${ciMatch.patchName} → ${mp.patchName}`);
      continue;
    }

    // 2. Only one user patch of the same type has a BC configured
    const sameType = userPatches.filter(up => up.patchType === mp.patchType && bc[up.patchName]);
    if (sameType.length === 1) {
      resolved[mp.patchName] = bc[sameType[0].patchName];
      console.log(`[snappy] BC引継ぎ (タイプ): ${sameType[0].patchName} → ${mp.patchName}`);
    }
  }
  return resolved;
}

// ── Per-patch ASCII STL generation ───────────────────────────────────────────

/**
 * Generate ASCII STL content from a patch's vertex buffer.
 * vertices: Float32Array where every 9 values = one triangle (v0,v1,v2 each xyz).
 */
function _genPatchSTL(patchName, vertices) {
  const lines = [`solid ${patchName}`];
  const nTri  = (vertices.length / 9) | 0;
  for (let i = 0; i < nTri; i++) {
    const b  = i * 9;
    const x0 = vertices[b],   y0 = vertices[b+1], z0 = vertices[b+2];
    const x1 = vertices[b+3], y1 = vertices[b+4], z1 = vertices[b+5];
    const x2 = vertices[b+6], y2 = vertices[b+7], z2 = vertices[b+8];
    // Face normal via cross product of two edges
    const ex = x1-x0, ey = y1-y0, ez = z1-z0;
    const fx = x2-x0, fy = y2-y0, fz = z2-z0;
    let nx = ey*fz - ez*fy, ny = ez*fx - ex*fz, nz = ex*fy - ey*fx;
    const len = Math.sqrt(nx*nx + ny*ny + nz*nz) || 1;
    nx /= len; ny /= len; nz /= len;
    lines.push(
      `  facet normal ${nx.toExponential(6)} ${ny.toExponential(6)} ${nz.toExponential(6)}`,
      `    outer loop`,
      `      vertex ${x0.toExponential(6)} ${y0.toExponential(6)} ${z0.toExponential(6)}`,
      `      vertex ${x1.toExponential(6)} ${y1.toExponential(6)} ${z1.toExponential(6)}`,
      `      vertex ${x2.toExponential(6)} ${y2.toExponential(6)} ${z2.toExponential(6)}`,
      `    endloop`,
      `  endfacet`
    );
  }
  lines.push(`endsolid ${patchName}`);
  return lines.join('\n') + '\n';
}
