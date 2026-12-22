interface RobotsRule {
  allow: boolean;
  pattern: string;
}

function matchesRobotsPattern(pattern: string, path: string): boolean {
  const anchoredEnd = pattern.endsWith('$');
  const effective = anchoredEnd ? pattern.slice(0, -1) : pattern;

  let p = 0;
  let s = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (s < path.length) {
    if (!anchoredEnd && p === effective.length) {
      return true;
    }
    if (p < effective.length && effective[p] === '*') {
      starIdx = p;
      matchIdx = s;
      p += 1;
    } else if (p < effective.length && effective[p] === path[s]) {
      p += 1;
      s += 1;
    } else if (starIdx !== -1) {
      p = starIdx + 1;
      matchIdx += 1;
      s = matchIdx;
    } else {
      break;
    }
  }

  while (p < effective.length && effective[p] === '*') {
    p += 1;
  }

  if (p !== effective.length) {
    return false;
  }

  return anchoredEnd ? s === path.length : true;
}

export function isBlockedByRobotsTxt(
  robotsTxt: string,
  targetPath: string,
  botToken = 'OzanScoreBot',
): boolean {
  const normalizedToken = botToken.trim().toLowerCase();
  if (!robotsTxt || !normalizedToken) {
    return false;
  }

  const path = targetPath ? (targetPath.startsWith('/') ? targetPath : `/${targetPath}`) : '/';
  const lines = robotsTxt.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);

  const rules: RobotsRule[] = [];
  let currentGroupMatchesBot = false;
  let sawRuleInCurrentGroup = false;

  for (const rawLine of lines) {
    const commentIdx = rawLine.indexOf('#');
    const cleanLine = (commentIdx === -1 ? rawLine : rawLine.slice(0, commentIdx)).trim();
    if (!cleanLine) {
      continue;
    }

    const colonIdx = cleanLine.indexOf(':');
    if (colonIdx === -1) {
      continue;
    }

    const field = cleanLine.slice(0, colonIdx).trim().toLowerCase();
    const value = cleanLine.slice(colonIdx + 1).trim();

    if (field === 'user-agent') {
      if (sawRuleInCurrentGroup) {
        currentGroupMatchesBot = false;
        sawRuleInCurrentGroup = false;
      }
      if (value.toLowerCase() === normalizedToken) {
        currentGroupMatchesBot = true;
      }
      continue;
    }

    if (field === 'allow' || field === 'disallow') {
      sawRuleInCurrentGroup = true;
      if (currentGroupMatchesBot && value !== '') {
        rules.push({ allow: field === 'allow', pattern: value });
      }
    }
  }

  let bestLength = -1;
  let bestAllow = true;

  for (const rule of rules) {
    if (!matchesRobotsPattern(rule.pattern, path)) {
      continue;
    }
    const len = rule.pattern.length;
    if (len > bestLength || (len === bestLength && rule.allow)) {
      bestLength = len;
      bestAllow = rule.allow;
    }
  }

  return bestLength !== -1 && !bestAllow;
}
