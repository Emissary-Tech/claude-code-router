// What a turn's model requests cost as routed, and what the same tokens would have
// cost on the router's priciest enabled model alone, priced with the router's own prices.
export type Spend = { routed: number; baseline: number }
// turnRouted: a step of the turn ran on a model other than the baseline model. Absent on a
// value an earlier version stored, read as false.
export type Savings = { baselineModel: string; turnId: string; turnRouted?: boolean; turn: Spend; session: Spend }

declare module 'claude-code' {
  interface PluginState {
    'emissary-router': { savings: Savings | null }
  }
}
