const TEST_FILE_PATTERNS = [
  /(?:^|\/)__tests__\//i,
  /(?:^|\/)__mocks__\//i,
  /(?:^|\/)__snapshots__\//i,
  /(?:^|\/)tests?\//i,
  /(?:^|\/)specs?\//i,
  /\.(?:test|spec|e2e|cy)\.[^/]+$/i,
  /_test\.(?:go|py|rs|rb|ts|js)$/i,
  /(?:^|\/)test_[^/]+\.py$/i,
  /\.snap$/i,
];

/** Returns true when a repository-relative path looks like an automated test or snapshot file. */
export function isTestFilePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').trim();
  if (!normalized) return false;
  return TEST_FILE_PATTERNS.some((pattern) => pattern.test(normalized));
}
