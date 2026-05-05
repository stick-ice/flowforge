/**
 * case-reader.js — Read an existing OpenFOAM case directory and extract
 * settings + boundary conditions that map back to FlowForge's UI state.
 */

const pj = (...args) => window.electron.pathJoin(...args);

// ── Low-level text helpers ────────────────────────────────────────────────────

function strip(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')   // block comments
    .replace(/\/\/[^\n]*/g, '');          // line comments
}

/** Extract the value of a simple "key value;" entry. */
function kw(text, key) {
  const m = new RegExp(`\\b${key}\\s+([^;\\n{]+?)\\s*;`).exec(text);
  return m ? m[1].trim() : null;
}

/** Extract numeric value from an OpenFOAM dimensional scalar: "key [dims] num;" */
function dimScalar(text, key) {
  const m = new RegExp(`\\b${key}\\b[^;]*?\\[\\s*[^\\]]*\\]\\s*([\\d.e+\\-]+)\\s*;`).exec(text);
  return m ? parseFloat(m[1]) : null;
}

/** Extract the content of the first matching "key { … }" block. */
function block(text, key) {
  const rx = new RegExp(`\\b${key}\\s*\\{`);
  const m  = rx.exec(text);
  if (!m) return null;
  let depth = 1, i = m.index + m[0].length;
  while (i < text.length && depth > 0) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') depth--;
    i++;
  }
  return text.slice(m.index + m[0].length, i - 1);
}

/** Read a case file and strip comments; returns null when missing. */
async function readText(caseDir, ...parts) {
  const path = await pj(caseDir, ...parts);
  const r    = await window.electron.readFile(path);
  return r.success ? strip(r.content) : null;
}

// ── Boundary-condition parser ─────────────────────────────────────────────────

/**
 * Parse the text content of a boundaryField{} block and merge entries
 * into the bcOut map:  bcOut[patchName][field] = { type, key: value, … }
 */
function parseBoundaryField(bfText, field, bcOut) {
  let i = 0;
  while (i < bfText.length) {
    // skip whitespace
    while (i < bfText.length && /\s/.test(bfText[i])) i++;
    if (i >= bfText.length) break;

    // read identifier (patch name)
    const nameStart = i;
    while (i < bfText.length && /[\w.]/.test(bfText[i])) i++;
    if (i === nameStart) { i++; continue; }
    const patchName = bfText.slice(nameStart, i);

    // advance to opening brace
    while (i < bfText.length && bfText[i] !== '{' && bfText[i] !== ';') i++;
    if (i >= bfText.length || bfText[i] === ';') { i++; continue; }

    // extract block content
    let depth = 1, start = ++i;
    while (i < bfText.length && depth > 0) {
      if (bfText[i] === '{') depth++;
      else if (bfText[i] === '}') depth--;
      i++;
    }
    const body = bfText.slice(start, i - 1);

    const typeM = /\btype\s+(\S+)\s*;/.exec(body);
    if (!typeM) continue;

    const entry = { type: typeM[1] };

    // grab every "key <anything>;" that isn't type or a nested block
    const kvRx = /\b(\w+)\s+((?:uniform|nonuniform)\s+[^;]+|[^;{}\n]+?)\s*;/g;
    let kvm;
    while ((kvm = kvRx.exec(body)) !== null) {
      if (kvm[1] === 'type') continue;
      entry[kvm[1]] = kvm[2].trim();
    }

    if (!bcOut[patchName]) bcOut[patchName] = {};
    bcOut[patchName][field] = entry;
  }
}

// ── Boundary file parser ──────────────────────────────────────────────────────

/**
 * Parse constant/polyMesh/boundary and return [{name, type}].
 * The file structure is:  N ( patchName { type X; ... } ... )
 */
function parseBoundaryFile(text) {
  const patches = [];
  const openIdx = text.indexOf('(');
  if (openIdx < 0) return patches;

  let i = openIdx + 1;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (i >= text.length || text[i] === ')') break;

    // read patch name
    const nameStart = i;
    while (i < text.length && /\S/.test(text[i])) i++;
    const name = text.slice(nameStart, i).trim();
    if (!name || name === '{' || name === '}') { i++; continue; }

    // advance to opening brace
    while (i < text.length && text[i] !== '{' && text[i] !== ')') i++;
    if (i >= text.length || text[i] === ')') break;

    // extract block
    let depth = 1, start = ++i;
    while (i < text.length && depth > 0) {
      if (text[i] === '{') depth++;
      else if (text[i] === '}') depth--;
      i++;
    }
    const body = text.slice(start, i - 1);
    const typeM = /\btype\s+(\S+)\s*;/.exec(body);
    if (typeM) patches.push({ name, type: typeM[1] });
  }
  return patches;
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Read a case directory and return { settings, bc } that can be merged into
 * FlowForge's state.  Missing files are silently skipped.
 *
 * @param {string} caseDir   Absolute path to the OpenFOAM case directory.
 * @returns {{ settings: object, bc: object, warnings: string[] }}
 */
export async function readCaseSettings(caseDir) {
  const settings    = {};
  const bc          = {};
  const warnings    = [];
  let   meshPatches = [];

  const warn = (msg) => { console.warn('[case-reader]', msg); warnings.push(msg); };

  // ── system/controlDict ────────────────────────────────────────────────────
  const ctrl = await readText(caseDir, 'system', 'controlDict');
  if (ctrl) {
    const app = kw(ctrl, 'application');
    if (app) settings.solver = app;

    const st = kw(ctrl, 'startTime');
    if (st && st !== 'latestTime' && st !== 'startTime') settings.ctrlStart = parseFloat(st);

    const et = parseFloat(kw(ctrl, 'endTime'));
    if (!isNaN(et)) settings.ctrlEnd = et;

    const dt = parseFloat(kw(ctrl, 'deltaT'));
    if (!isNaN(dt)) settings.ctrlDt = dt;

    const wi = parseFloat(kw(ctrl, 'writeInterval'));
    if (!isNaN(wi)) settings.ctrlWriteInterval = wi;

    const mc = parseFloat(kw(ctrl, 'maxCo'));
    if (!isNaN(mc)) settings.ctrlMaxCo = mc;

    const at = kw(ctrl, 'adjustTimeStep');
    if (at) settings.ctrlAdjustTs = at;

    const wf = kw(ctrl, 'writeFormat');
    if (wf) settings.ctrlWriteFormat = wf;
  } else {
    warn('system/controlDict が見つかりません');
  }

  // ── constant/transportProperties ─────────────────────────────────────────
  const tp = await readText(caseDir, 'constant', 'transportProperties');
  if (tp) {
    const nu  = dimScalar(tp, 'nu');
    if (nu  != null) settings.nu  = nu;
    const rho = dimScalar(tp, 'rho');
    if (rho != null) settings.rho = rho;
    const lam = dimScalar(tp, 'lambda');
    if (lam != null) settings.lambda = lam;
    const cp  = dimScalar(tp, 'Cp');
    if (cp  != null) settings.Cp = cp;
  }

  // ── constant/turbulenceProperties ────────────────────────────────────────
  const turb = await readText(caseDir, 'constant', 'turbulenceProperties');
  if (turb) {
    const simType = kw(turb, 'simulationType');
    if (simType) {
      settings.simType = simType;
      const inner = block(turb, simType);
      if (inner) {
        const model = kw(inner, 'RASModel') || kw(inner, 'LESModel') || kw(inner, 'SGSModel');
        if (model) settings.turbulence = model;
        const coeff = kw(inner, 'turbulence');
        if (coeff) settings._turbulenceOn = coeff;
      }
    }
  }

  // ── system/blockMeshDict ──────────────────────────────────────────────────
  const bmd = await readText(caseDir, 'system', 'blockMeshDict');
  if (bmd) {
    // Vertices: find min/max of all coordinate triples
    const vertsM = /\bvertices\s*\(([\s\S]*?)\)\s*;/.exec(bmd);
    if (vertsM) {
      const nums = vertsM[1].match(/-?[\d.e+\-]+/g)?.map(Number) ?? [];
      if (nums.length >= 6) {
        let xMin = Infinity, yMin = Infinity, zMin = Infinity;
        let xMax = -Infinity, yMax = -Infinity, zMax = -Infinity;
        for (let i = 0; i + 2 < nums.length; i += 3) {
          xMin = Math.min(xMin, nums[i]);   xMax = Math.max(xMax, nums[i]);
          yMin = Math.min(yMin, nums[i+1]); yMax = Math.max(yMax, nums[i+1]);
          zMin = Math.min(zMin, nums[i+2]); zMax = Math.max(zMax, nums[i+2]);
        }
        settings.bmXmin = xMin; settings.bmYmin = yMin; settings.bmZmin = zMin;
        settings.bmXmax = xMax; settings.bmYmax = yMax; settings.bmZmax = zMax;
      }
    }
    // hex block: "hex (…) (nx ny nz) simpleGrading (gx gy gz)"
    const hexM = /\bhex\s*\([^)]+\)\s*\((\d+)\s+(\d+)\s+(\d+)\)\s+simpleGrading\s*\(([^)]+)\)/.exec(bmd);
    if (hexM) {
      settings.bmNx = parseInt(hexM[1]);
      settings.bmNy = parseInt(hexM[2]);
      settings.bmNz = parseInt(hexM[3]);
      const grad = hexM[4].trim().split(/\s+/).map(Number);
      if (grad.length >= 3) {
        settings.bmGx = grad[0]; settings.bmGy = grad[1]; settings.bmGz = grad[2];
      }
    }
  }

  // ── system/snappyHexMeshDict ──────────────────────────────────────────────
  const snappy = await readText(caseDir, 'system', 'snappyHexMeshDict');
  if (snappy) {
    settings.meshType = 'snappyHexMesh';

    // Refinement levels
    const refSurf = block(snappy, 'refinementSurfaces');
    if (refSurf) {
      const lvl = /\blevel\s*\(\s*(\d+)\s+(\d+)\s*\)/.exec(refSurf);
      if (lvl) {
        settings.snappySurfMin = parseInt(lvl[1]);
        settings.snappySurfMax = parseInt(lvl[2]);
      }
    }

    // Layers
    const addLayers = block(snappy, 'addLayersControls');
    if (addLayers) {
      const layersBlk = block(addLayers, 'layers');
      if (layersBlk) {
        const nl = /nSurfaceLayers\s+(\d+)/.exec(layersBlk);
        if (nl) settings.snappyLayers = parseInt(nl[1]);
      }
      const exp = /\bexpansionRatio\s+([\d.]+)/.exec(addLayers);
      if (exp) settings.snappyExpansion = parseFloat(exp[1]);
    }

    // locationInMesh
    const loc = /\blocationInMesh\s*\(\s*([\d.e+\-]+)\s+([\d.e+\-]+)\s+([\d.e+\-]+)\s*\)/.exec(snappy);
    if (loc) {
      settings.snappyLocX = parseFloat(loc[1]);
      settings.snappyLocY = parseFloat(loc[2]);
      settings.snappyLocZ = parseFloat(loc[3]);
    }

    const mt = /\bmergeTolerance\s+([\d.e+\-]+)\s*;/.exec(snappy);
    if (mt) settings.snappyMergeTol = parseFloat(mt[1]);
  } else if (bmd) {
    settings.meshType = 'blockMesh';
  }

  // ── system/fvSchemes ──────────────────────────────────────────────────────
  const fvs = await readText(caseDir, 'system', 'fvSchemes');
  if (fvs) {
    const ddtBlk = block(fvs, 'ddtSchemes');
    if (ddtBlk) {
      const v = kw(ddtBlk, 'default');
      if (v) settings.fvDdt = v;
    }
    const gradBlk = block(fvs, 'gradSchemes');
    if (gradBlk) {
      const v = kw(gradBlk, 'default');
      if (v) settings.fvGrad = v;
    }
    const divBlk = block(fvs, 'divSchemes');
    if (divBlk) {
      // Try specific U entry first, then default
      const uEntry = /\bdiv\s*\(\s*(?:phi|\\phi)\s*,\s*U\s*\)\s+([^;]+);/.exec(divBlk);
      const defEntry = kw(divBlk, 'default');
      const v = uEntry ? uEntry[1].trim() : defEntry;
      if (v && v !== 'none') settings.fvDivU = v;
    }
    const lapBlk = block(fvs, 'laplacianSchemes');
    if (lapBlk) {
      const v = kw(lapBlk, 'default');
      if (v) settings.fvLap = v;
    }
  }

  // ── system/fvSolution ─────────────────────────────────────────────────────
  const fvsol = await readText(caseDir, 'system', 'fvSolution');
  if (fvsol) {
    const solversBlk = block(fvsol, 'solvers');
    if (solversBlk) {
      // p / p_rgh / pcorr — first block whose name starts with p
      const pBlk = block(solversBlk, 'p') || block(solversBlk, '"p[^"]*"') || block(solversBlk, 'p_rgh');
      if (pBlk) {
        const v = kw(pBlk, 'solver');
        if (v) settings.fvPSolver = v;
      }
      const uBlk = block(solversBlk, 'U');
      if (uBlk) {
        const v = kw(uBlk, 'solver');
        if (v) settings.fvUSolver = v;
        const tol = parseFloat(kw(uBlk, 'tolerance'));
        if (!isNaN(tol)) settings.fvResidual = tol;
      }
    }
    // nNonOrthogonalCorrectors / nCorrectors from SIMPLE, PISO, or PIMPLE block
    for (const blkName of ['SIMPLE', 'PISO', 'PIMPLE']) {
      const blk2 = block(fvsol, blkName);
      if (!blk2) continue;
      const nOrtho = parseInt(kw(blk2, 'nNonOrthogonalCorrectors'));
      if (!isNaN(nOrtho)) settings.fvNOrtho = nOrtho;
      const nCorr = parseInt(kw(blk2, 'nCorrectors'));
      if (!isNaN(nCorr)) settings.fvNCorr = nCorr;
      break;
    }
  }

  // ── constant/polyMesh/boundary → patch names + types ──────────────────────
  const boundary = await readText(caseDir, 'constant', 'polyMesh', 'boundary');
  if (boundary) {
    meshPatches = parseBoundaryFile(boundary);
  }

  // ── 0/ field files → boundary conditions ─────────────────────────────────
  const fields = ['U', 'p', 'p_rgh', 'k', 'omega', 'epsilon', 'nut', 'alphat', 'T', 'nuTilda'];
  for (const field of fields) {
    const text = await readText(caseDir, '0', field);
    if (!text) continue;
    const bfBlk = block(text, 'boundaryField');
    if (bfBlk) parseBoundaryField(bfBlk, field, bc);
  }

  return { settings, bc, warnings, meshPatches };
}
