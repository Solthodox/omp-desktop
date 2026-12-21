'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

/**
 * Strips Solidity comments (line // and block /* ... *\/) and string literals
 * ("..." and '...') while preserving exact newline positions and character offsets.
 */
function stripSolidityCommentsAndStrings(source) {
  if (typeof source !== 'string') return '';
  const out = new Array(source.length);
  let i = 0;
  const len = source.length;

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    // Line comment
    if (ch === '/' && next === '/') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 2;
      while (i < len && source[i] !== '\n') {
        out[i] = ' ';
        i++;
      }
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 2;
      while (i < len) {
        if (source[i] === '*' && i + 1 < len && source[i + 1] === '/') {
          out[i] = ' ';
          out[i + 1] = ' ';
          i += 2;
          break;
        }
        out[i] = source[i] === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }

    // String literals ("..." or '...')
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out[i] = ' ';
      i++;
      while (i < len) {
        if (source[i] === '\\' && i + 1 < len) {
          out[i] = ' ';
          out[i + 1] = source[i + 1] === '\n' ? '\n' : ' ';
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          out[i] = ' ';
          i++;
          break;
        }
        out[i] = source[i] === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }

    out[i] = ch;
    i++;
  }

  return out.join('');
}

const VISIBILITY_KEYWORDS = new Set(['external', 'public', 'internal', 'private']);
const MUTABILITY_KEYWORDS = new Set(['view', 'pure', 'payable']);
const IGNORED_HEADER_TOKENS = new Set([
  'virtual', 'override', 'returns', 'memory', 'calldata', 'storage',
  'constant', 'immutable', 'function', 'constructor', 'receive', 'fallback', 'modifier',
]);

function parseFunctionHeader(headerText) {
  const collapsed = headerText.replace(/\s+/g, ' ').trim();
  const kindMatch = collapsed.match(/^(function|modifier|constructor|receive|fallback)\b(?:\s+([A-Za-z_$][A-Za-z0-9_$]*))?/);
  if (!kindMatch) return null;
  const kind = kindMatch[1];
  const functionName = kindMatch[2] || kind;

  // Strip parameter list (...) and returns (...) to inspect trailing qualifiers/modifiers
  let afterParams = collapsed;
  const firstParen = collapsed.indexOf('(');
  if (firstParen >= 0) {
    let depth = 0;
    let end = -1;
    for (let i = firstParen; i < collapsed.length; i++) {
      if (collapsed[i] === '(') depth++;
      else if (collapsed[i] === ')') {
        depth--;
        if (depth === 0) { end = i; break; }
      }
    }
    afterParams = end >= 0 ? collapsed.slice(end + 1) : '';
  }

  // Remove returns (...) clause
  const withoutReturns = afterParams.replace(/\breturns\s*\([^)]*\)/g, ' ');
  // Remove override(...) args
  const withoutOverride = withoutReturns.replace(/\boverride\s*\([^)]*\)/g, ' override ');
  // Extract modifier-like tokens (including modifier(arg) calls)
  const tokens = withoutOverride.match(/[A-Za-z_$][A-Za-z0-9_$]*(?:\s*\([^)]*\))?/g) || [];

  let visibility = null;
  let mutability = null;
  const modifiers = [];

  for (const rawToken of tokens) {
    const baseName = rawToken.split('(')[0].trim();
    if (VISIBILITY_KEYWORDS.has(baseName)) {
      visibility = baseName;
    } else if (MUTABILITY_KEYWORDS.has(baseName)) {
      mutability = baseName;
    } else if (!IGNORED_HEADER_TOKENS.has(baseName)) {
      modifiers.push(rawToken.replace(/\s+/g, ' ').trim());
    }
  }

  return {
    kind,
    functionName,
    visibility,
    mutability,
    modifiers,
    signature: collapsed.slice(0, 220),
  };
}

/**
 * Finds the enclosing Solidity contract/library/interface and function/modifier
 * for a given 1-based line number using comment/string-stripped source.
 */
function extractEnclosingSymbol(source, lineNumber) {
  const stripped = stripSolidityCommentsAndStrings(source);
  const lines = stripped.split('\n');
  const targetIdx = Math.max(0, Math.min(lines.length - 1, (Number(lineNumber) || 1) - 1));

  // Track brace depth per line to know which blocks are open at targetIdx
  const openBlocks = [];
  let braceDepth = 0;
  let pendingContract = null;
  let pendingFn = null;

  for (let i = 0; i <= targetIdx; i++) {
    const line = lines[i];
    const contractMatch = line.match(/\b(?:abstract\s+)?(contract|library|interface)\s+([A-Za-z_$][A-Za-z0-9_$]*)/);
    if (contractMatch) {
      pendingContract = { kind: contractMatch[1], name: contractMatch[2], startLine: i + 1 };
    }
    const fnStartMatch = line.match(/\b(function|modifier|constructor|receive|fallback)\b/);
    if (fnStartMatch && !pendingFn) {
      pendingFn = { startLine: i + 1, header: line.slice(fnStartMatch.index) };
    } else if (pendingFn) {
      pendingFn.header += ' ' + line;
    }

    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (ch === '{') {
        braceDepth++;
        if (pendingFn) {
          const headerUpToBrace = pendingFn.header.split('{')[0];
          const parsed = parseFunctionHeader(headerUpToBrace);
          openBlocks.push({ type: 'function', depth: braceDepth, startLine: pendingFn.startLine, parsed });
          pendingFn = null;
        } else if (pendingContract) {
          openBlocks.push({ type: 'contract', depth: braceDepth, ...pendingContract });
          pendingContract = null;
        }
      } else if (ch === ';') {
        // Abstract / interface function declaration without body
        if (pendingFn && !pendingFn.header.includes('{')) {
          pendingFn = null;
        }
      } else if (ch === '}') {
        while (openBlocks.length && openBlocks[openBlocks.length - 1].depth >= braceDepth) {
          openBlocks.pop();
        }
        braceDepth = Math.max(0, braceDepth - 1);
      }
    }
  }

  let contractBlock = null;
  let fnBlock = null;
  for (const blk of openBlocks) {
    if (blk.type === 'contract') contractBlock = blk;
    if (blk.type === 'function') fnBlock = blk;
  }

  return {
    contractName: contractBlock?.name || null,
    contractKind: contractBlock?.kind || null,
    functionName: fnBlock?.parsed?.functionName || null,
    functionKind: fnBlock?.parsed?.kind || null,
    visibility: fnBlock?.parsed?.visibility || null,
    mutability: fnBlock?.parsed?.mutability || null,
    modifiers: fnBlock?.parsed?.modifiers || [],
    signature: fnBlock?.parsed?.signature || null,
    functionStartLine: fnBlock?.startLine || null,
  };
}

function resolveInsideWorkspace(cwd, relOrAbsPath) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
    throw new Error('Workspace path must be absolute.');
  }
  if (typeof relOrAbsPath !== 'string' || !relOrAbsPath.trim()) {
    throw new Error('Target file path is required.');
  }
  const resolved = path.resolve(cwd, relOrAbsPath.trim());
  const rel = path.relative(cwd, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Target file must be inside the workspace directory.');
  }
  return { resolved, rel: rel.replace(/\\/g, '/') };
}

/**
 * Deterministic guard & source cite-checker.
 * Verifies that `file:line` exists in the workspace, extracts its enclosing Solidity symbol,
 * and if `claimedGuard` is given, checks whether it appears in executable Solidity code
 * (not solely inside a comment or string literal).
 */
async function citeCheckFinding(cwd, { file, line = 1, claimedGuard = '', windowLines = 40 } = {}) {
  const { resolved, rel } = resolveInsideWorkspace(cwd, file);
  const stat = await fs.lstat(resolved);
  if (!stat.isFile()) {
    throw new Error(`Target is not a regular file: ${rel}`);
  }
  const source = await fs.readFile(resolved, 'utf8');
  const fileSha256 = crypto.createHash('sha256').update(source).digest('hex');
  const rawLines = source.split('\n');
  const lineNum = Math.max(1, Math.min(rawLines.length, Math.floor(Number(line) || 1)));

  const stripped = stripSolidityCommentsAndStrings(source);
  const strippedLines = stripped.split('\n');
  const enclosing = extractEnclosingSymbol(source, lineNum);

  const startIdx = Math.max(0, (enclosing.functionStartLine ? enclosing.functionStartLine - 1 : lineNum - 1 - windowLines));
  const endIdx = Math.min(strippedLines.length - 1, lineNum - 1 + windowLines);
  const rawWindow = rawLines.slice(startIdx, endIdx + 1).join('\n');
  const strippedWindow = strippedLines.slice(startIdx, endIdx + 1).join('\n');

  const guard = typeof claimedGuard === 'string' ? claimedGuard.trim() : '';
  let guardFoundInCode = null;
  let guardOnlyInComment = false;
  let verified = true;
  let reason = 'Source line anchored in workspace.';

  if (guard) {
    const inStripped = strippedWindow.includes(guard);
    const inRaw = rawWindow.includes(guard);
    guardFoundInCode = inStripped;
    guardOnlyInComment = !inStripped && inRaw;
    verified = inStripped;
    if (inStripped) {
      reason = `Guard "${guard}" verified in executable Solidity code near ${rel}:${lineNum}.`;
    } else if (guardOnlyInComment) {
      reason = `Hallucinated guard: "${guard}" appears ONLY in a comment or string literal, not executable code.`;
    } else {
      reason = `Guard "${guard}" was NOT found near ${rel}:${lineNum}.`;
    }
  } else {
    const strippedLineText = (strippedLines[lineNum - 1] || '').trim();
    if (!strippedLineText) {
      verified = false;
      reason = `Line ${rel}:${lineNum} contains no executable Solidity code (blank or comment-only).`;
    }
  }

  return {
    verified,
    file: rel,
    line: lineNum,
    fileSha256,
    lineText: (rawLines[lineNum - 1] || '').trim().slice(0, 240),
    enclosing,
    claimedGuard: guard || null,
    guardFoundInCode,
    guardOnlyInComment,
    reason,
    checkedAt: new Date().toISOString(),
  };
}

module.exports = {
  stripSolidityCommentsAndStrings,
  extractEnclosingSymbol,
  resolveInsideWorkspace,
  citeCheckFinding,
};
