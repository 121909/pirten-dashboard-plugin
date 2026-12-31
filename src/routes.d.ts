type RouteNode = { id: string; label: string; state: string; parent?: string }
export type RouteGraph = {
  columns: RouteNode[][]
  edges: { from: string; to: string; active: boolean; state: string; noteIndices: number[] }[]
  notes: string[]
  summary: string[]
}
export const orderKey: string
export function escapeHtml(value: unknown): string
export function maskAccount(value: unknown, masked?: boolean): string
export function providerLabels(data: Record<string, unknown>): Map<string, string>
export function buildGraph(data: Record<string, unknown>, text?: (value: unknown) => string | null): RouteGraph
export function accountGroups<Account>(graph: RouteGraph, accounts: Account[]): { id: string; name: string; title: string; accounts: Account[] }[]
export function renderGraph(root: HTMLElement, graph: RouteGraph, order: unknown, save: (order: string[]) => void): void
