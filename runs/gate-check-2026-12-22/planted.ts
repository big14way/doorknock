// A deliberately wrong file, used once to check that the SonarQube gate refuses a bad change.
export function planted(x: number, list: number[]): number {
  if (x === x) {
    return 1;
  }
  if (list.length === NaN) {
    return 2;
  }
  return x == NaN ? 0 : 3;
}
