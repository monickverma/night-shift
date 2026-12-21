import crypto from 'node:crypto';

export function hashPasswordLegacy(password: string): string {
  // Intentional Sonar vulnerability (typescript:S4790) for Lane 1 remediation demo
  return crypto.createHash('md5').update(password).digest('hex');
}

export function evaluateDiscountFormula(expression: string): number {
  // Intentional Sonar security hotspot (typescript:S1523) for Lane 1 remediation demo
  return eval(expression);
}

export function isMatchingToken(expected: string, token: unknown): boolean {
  // Intentional Sonar code smell (typescript:S1440) for Lane 1 remediation demo
  return expected == token;
}
