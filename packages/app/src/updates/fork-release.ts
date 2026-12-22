export const FORK_RELEASE_API_URL =
  "https://api.github.com/repos/HamiltonHuaji/paseo/releases/latest";

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  beta: number | null;
}

function parseVersion(value: string): ParsedVersion | null {
  const match = value
    .trim()
    .replace(/^v/i, "")
    .match(/^(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)(?:-beta\.(?<beta>\d+))?$/);
  if (!match?.groups) return null;

  return {
    major: Number(match.groups.major),
    minor: Number(match.groups.minor),
    patch: Number(match.groups.patch),
    beta: match.groups.beta === undefined ? null : Number(match.groups.beta),
  };
}

export function compareForkVersions(left: string, right: string): number | null {
  const parsedLeft = parseVersion(left);
  const parsedRight = parseVersion(right);
  if (!parsedLeft || !parsedRight) return null;

  for (const key of ["major", "minor", "patch"] as const) {
    if (parsedLeft[key] !== parsedRight[key]) return parsedLeft[key] - parsedRight[key];
  }
  if (parsedLeft.beta === parsedRight.beta) return 0;
  if (parsedLeft.beta === null) return 1;
  if (parsedRight.beta === null) return -1;
  return parsedLeft.beta - parsedRight.beta;
}
