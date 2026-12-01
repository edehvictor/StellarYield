import { useEffect, useState } from 'react';
import {
  RefreshCw,
  AlertTriangle,
  Flame,
  Layers,
  Activity,
  Zap,
  TrendingDown,
  TrendingUp,
  Percent,
  Download,
} from 'lucide-react';
import { apiUrl } from '../../lib/api';
import { useBackendStatus } from '../../hooks/useBackendStatus';
import { BackendUnavailable } from '../../components/BackendUnavailable';


import {
  bpsToPercent,
  formatApy,
  formatComparisonCurrency,
} from '../../features/strategies/strategyComparisonMath';
import {
  downloadStrategyComparisonExport,
  isComparableStrategy,
  type StrategyComparisonExportFormat,
  type StrategyYield,
} from './strategyComparisonExport';
import { formatShortFingerprint } from '../../../../shared/types/strategyComparisonConfigFingerprint';
import { runWithStrategyComparisonContext } from '../../features/strategies/strategyComparisonContext';
import type { SimulationContext } from '@stellaryield/sdk';

const STRATEGY_THEMES: Record<string, { bg: string; text: string; shadow: string }> = {
  Blend: { bg: 'from-violet-500/20 to-indigo-600/20', text: 'text-indigo-400', shadow: 'shadow-indigo-500/20' },
  Soroswap: { bg: 'from-cyan-500/20 to-blue-600/20', text: 'text-cyan-400', shadow: 'shadow-cyan-500/20' },
  DeFindex: { bg: 'from-amber-500/20 to-orange-600/20', text: 'text-amber-400', shadow: 'shadow-amber-500/20' },
};

function getErrorMessage(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : 'Failed to fetch strategies';
}

export default function StrategyComparison() {
  const [data, setData] = useState<StrategyYield[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [comparisonVersion, setComparisonVersion] = useState<number>(1);
  const [selectedStrategyId, setSelectedStrategyId] = useState<string | null>(null);
  const [conflictNotice, setConflictNotice] = useState<string | null>(null);
  const [validationWarning, setValidationWarning] = useState<string | null>(null);
  const [comparisonContext, setComparisonContext] = useState<SimulationContext | null>(null);
  const [isUpdatingSelection, setIsUpdatingSelection] = useState(false);
  const [selectionNotice, setSelectionNotice] = useState<string | null>(null);
  const pendingSelectionRef = useRef<{ strategyId: string; operationIdentity: string } | null>(null);
  const backendStatus = useBackendStatus();

  const fetchStrategies = async () => {
    try {
      setError(null);
      setLoading(true);
      const res = await fetch(apiUrl('/api/yields'));
      setConflictNotice(null);
      setValidationWarning(null);
      setLoading(true);

      const { result: res, context } = await runWithStrategyComparisonContext(
        () => fetch(apiUrl('/api/yields')),
        {
          onTransition: 'refresh',
          stateSnapshot: { strategies: data, selectedStrategyId, comparisonVersion },
        },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const yields: unknown = await res.json();
      // A payload that is not a list is a failed fetch: keep the strategies
      // already on screen untouched and show the retry state.
      if (!Array.isArray(yields)) throw new Error('Malformed strategy payload');

      // Validate untrusted fields at the boundary (#1922): finite numbers,
      // non-negative USD amounts, a 0-100 risk score and 0-10,000 bps fees.
      // Malformed entries are skipped; nothing is computed from them.
      const strategies = yields.filter(isComparableStrategy);

      setData(strategies);
      setComparisonContext(context);
    } catch (err: unknown) {
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const handleSelectStrategy = async (strategyName: string) => {
    const stratId = strategyName.toLowerCase();
    const wallet = "G_CURRENT_USER";
    // One identity per intended selection (#1923). Retrying the same
    // selection after a lost response reuses it, so the server replays the
    // kept write instead of allocating twice.
    const pending = pendingSelectionRef.current;
    const operationIdentity =
      pending && pending.strategyId === stratId
        ? pending.operationIdentity
        : newComparisonOperationIdentity();
    pendingSelectionRef.current = { strategyId: stratId, operationIdentity };

    try {
      setConflictNotice(null);
      setSelectionNotice(null);
      setIsUpdatingSelection(true);

      if (!comparisonContext) {
        throw new Error('Refresh the strategy comparison before selecting a strategy.');
      }

      const { result: res, observedContext } = await runWithStrategyComparisonContext(
        () => selectStrategySafely(wallet, stratId, 1000, {
          expectedVersion: comparisonVersion,
        }),
        {
          expected: comparisonContext,
          onTransition: 'reject',
          stateSnapshot: { selectedStrategyId, comparisonVersion },
        },
      );
      const res = await selectStrategySafely(wallet, stratId, 1000, {
        expectedVersion: comparisonVersion,
        operationIdentity,
      });

      pendingSelectionRef.current = null;
      setSelectedStrategyId(stratId);
      setComparisonVersion(res.version);
      setComparisonContext(observedContext);
    } catch (err: unknown) {
      if (err instanceof StrategyComparisonConflictError) {
        pendingSelectionRef.current = null;
        setConflictNotice(
          `Concurrent state change detected. Another session updated strategy workspace to v${err.currentVersion}. Synchronized safely without state corruption.`,
        );
        setComparisonVersion(err.currentVersion);
        if (err.currentState?.selectedStrategyId) {
          setSelectedStrategyId(err.currentState.selectedStrategyId);
        }
      } else if (err instanceof StrategyComparisonOutcomeUnknownError) {
        // Keep the pending identity: selecting the same strategy again is a
        // safe retry, and the current selection stays as it was.
        setSelectionNotice(
          `Could not confirm the ${strategyName} selection. Your current selection and allocations are unchanged on this screen; select ${strategyName} again to retry safely.`,
        );
      } else {
        setValidationWarning(`${getErrorMessage(err)} Refresh the comparison before trying again.`);
        pendingSelectionRef.current = null;
        setSelectionNotice(getErrorMessage(err));
      }
    } finally {
      setIsUpdatingSelection(false);
    }
  };

  const handleExport = (format: StrategyComparisonExportFormat) => {
    downloadStrategyComparisonExport(data, format);
  };

  useEffect(() => {
    fetchStrategies();
  }, []);

  // Show backend unavailable state if backend is down
  if (backendStatus === "unavailable" && !data.length) {
    return (
      <div className="space-y-8 animate-in fade-in slide-in-from-bottom-4 duration-700">
        <header className="mb-6">
          <h2 className="text-4xl font-extrabold tracking-tight mb-2">Strategy Comparison</h2>
        </header>
        <BackendUnavailable 
          featureName="Strategy Comparison"
          reason="Unable to fetch strategy data. The backend service is currently unavailable."
          onRetry={fetchStrategies}
        />
      </div>
    );
  }

  if (error) {
    return (
      <div className="space-y-8 animate-in fade-in slide-in-from-bottom-4 duration-700">
        <header className="mb-6">
          <h2 className="text-4xl font-extrabold tracking-tight mb-2">Strategy Comparison</h2>
        </header>
        <BackendUnavailable 
          featureName="Strategy Comparison"
          reason="The backend service is currently disconnected or unavailable. Please try again later."
          onRetry={fetchStrategies}
        />
      </div>
    );
  }

  const renderSkeleton = () => (
    <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
      {Array.from({ length: 3 }).map((_, i) => (
        <div key={i} className="glass-card p-6 animate-pulse border border-white/5">
          <div className="h-8 bg-white/5 rounded w-1/2 mb-6"></div>
          <div className="space-y-4">
             <div className="h-16 bg-white/5 rounded-xl"></div>
             <div className="h-16 bg-white/5 rounded-xl"></div>
             <div className="h-16 bg-white/5 rounded-xl"></div>
             <div className="h-16 bg-white/5 rounded-xl"></div>
          </div>
        </div>
      ))}
    </div>
  );

  return (
    <div className="space-y-8 animate-in fade-in slide-in-from-bottom-4 duration-700">
      <header className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div>
          <div className="flex items-center gap-3 mb-2">
            <div className="bg-emerald-500/20 p-2.5 rounded-xl border border-emerald-500/30 shadow-lg shadow-emerald-500/20">
              <Zap size={22} className="text-emerald-400" />
            </div>
            <h2 className="text-4xl font-extrabold tracking-tight bg-clip-text text-transparent bg-gradient-to-r from-white to-gray-400">
              Strategy Comparison Workspace
            </h2>
          </div>
          <p className="text-gray-400 ml-[52px]">
            Side-by-side analysis of risk, liquidity, and rebalancing approaches.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            onClick={fetchStrategies}
            disabled={loading}
            className="btn-secondary flex items-center gap-2 text-sm disabled:opacity-50"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            {loading ? 'Analyzing...' : 'Refresh Analysis'}
          </button>
          <button
            type="button"
            onClick={() => handleExport('csv')}
            disabled={loading || data.length === 0}
            aria-label={
              data.length === 0
                ? 'No strategies available to export as CSV'
                : 'Export strategy comparison as CSV'
            }
            className="btn-secondary flex items-center gap-2 text-sm disabled:opacity-50"
          >
            <Download size={14} />
            CSV
          </button>
          <button
            type="button"
            onClick={() => handleExport('json')}
            disabled={loading || data.length === 0}
            aria-label={
              data.length === 0
                ? 'No strategies available to export as JSON'
                : 'Export strategy comparison as JSON'
            }
            className="btn-secondary flex items-center gap-2 text-sm disabled:opacity-50"
          >
            <Download size={14} />
            JSON
          </button>
        </div>
      </header>

      {selectionNotice && (
        <div
          role="alert"
          data-testid="selection-retry-notice"
          className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-between text-amber-200 text-sm"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle size={18} className="text-amber-400 flex-shrink-0" />
            <span>{selectionNotice}</span>
          </div>
          <button
            onClick={() => setSelectionNotice(null)}
            className="text-xs text-gray-400 hover:text-white ml-4"
          >
            Dismiss
          </button>
        </div>
      )}

      {conflictNotice && (
        <div
          role="status"
          data-testid="concurrent-conflict-notice"
          className="p-4 rounded-xl bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-between text-indigo-200 text-sm animate-in fade-in"
        >
          <div className="flex items-center gap-2">
            <Activity size={18} className="text-indigo-400 flex-shrink-0" />
            <span>{conflictNotice}</span>
          </div>
          <button
            onClick={() => setConflictNotice(null)}
            className="text-xs text-gray-400 hover:text-white ml-4"
          >
            Dismiss
          </button>
        </div>
      )}

      {validationWarning && (
        <div role="alert" data-testid="strategy-context-warning" className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-sm">
          {validationWarning}
        </div>
      )}

      {error && data.length > 0 && (
        <div
          role="alert"
          className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-between text-amber-200 text-sm animate-in fade-in"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle size={18} className="text-amber-400 flex-shrink-0" />
            <span>
              Failed to refresh strategies: {error}. Existing strategy comparisons and balances remain preserved.
            </span>
          </div>
          <button
            onClick={fetchStrategies}
            className="px-3 py-1 bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 rounded text-xs font-semibold ml-4"
          >
            Retry
          </button>
        </div>
      )}

      {loading ? (
        renderSkeleton()
      ) : data.length === 0 ? (
        <div
          className="glass-panel p-12 text-center border border-white/10"
          data-testid="strategy-export-empty-state"
        >
          <AlertTriangle size={32} className="text-gray-500 mx-auto mb-4" />
          <h3 className="text-xl font-bold mb-2">No Strategy Data Available</h3>
          <p className="text-gray-400 max-w-md mx-auto">
            Export actions unlock once Blend, Soroswap, or DeFindex strategy
            rows are available.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 relative">
          {data.map((strategy, i) => {
            const theme = STRATEGY_THEMES[strategy.protocolName] || { bg: 'bg-white/5', text: 'text-gray-400', shadow: '' };
            return (
              <div
                key={strategy.protocolName}
                style={{ animationDelay: `${i * 100}ms` }}
                className={`glass-card overflow-hidden border border-white/5 hover:border-white/20 transition-all duration-300 shadow-2xl ${theme.shadow}`}
              >
                {/* Header */}
                <div className={`p-6 bg-gradient-to-br ${theme.bg} border-b border-white/10`}>
                  <h3 className="text-3xl font-black text-white mb-2 tracking-tight">
                    {strategy.protocolName}
                  </h3>
                  <div className="flex items-center gap-2 text-sm font-medium text-white/80 uppercase tracking-widest">
                     <span className="flex items-center gap-1"><Activity size={14}/> Score: {strategy.riskScore}/100</span>
                  </div>
                </div>

                <div className="p-6 space-y-5 flex-1 flex flex-col">
                  {/* APY Wrap */}
                  <div className="bg-white/5 rounded-2xl p-4 border border-white/10 relative overflow-hidden group">
                    <div className="absolute inset-0 bg-gradient-to-r from-emerald-500/0 via-emerald-500/5 to-emerald-500/0 opacity-0 group-hover:opacity-100 transition-opacity duration-700"></div>
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-gray-400 text-sm font-medium flex items-center gap-2">
                        <Flame size={14} className={theme.text} /> Projected APY
                      </span>
                    </div>
                    <div className="flex items-baseline gap-2">
                      <span className="text-4xl font-black text-white">
                        {formatApy(strategy.totalApy)}<span className="text-2xl text-emerald-400">%</span>
                      </span>
                    </div>
                  </div>

                  {/* Features List */}
                  <div className="grid grid-cols-2 gap-4">
                    {/* Rebalancing */}
                    <div className="bg-white/5 rounded-xl p-4 border border-white/10 hover:bg-white/10 transition-colors">
                      <span className="text-gray-400 text-xs font-semibold uppercase tracking-wider mb-1 block">
                        Rebalancing
                      </span>
                      <span className="text-white font-bold text-sm">
                        {strategy.rebalancingBehavior || "Standard"}
                      </span>
                    </div>
                    {/* Capital Efficiency */}
                    <div className="bg-white/5 rounded-xl p-4 border border-white/10 hover:bg-white/10 transition-colors">
                      <span className="text-gray-400 text-xs font-semibold uppercase tracking-wider mb-1 block">
                        Efficiency
                      </span>
                      <span className="text-white font-bold text-sm flex items-center gap-1">
                        <TrendingUp size={14} className="text-cyan-400"/>
                        {strategy.capitalEfficiencyPct || 100}%
                      </span>
                    </div>
                  </div>

                  {/* Liquidity */}
                  <div className="bg-white/5 rounded-xl p-4 border border-white/10 flex justify-between items-center hover:bg-white/10 transition-colors">
                    <div className="flex items-center gap-3">
                      <div className="p-2 rounded-lg bg-blue-500/20 text-blue-400">
                        <Layers size={18} />
                      </div>
                      <div>
                        <span className="text-gray-400 text-xs font-semibold uppercase tracking-wider mb-1 block">
                          Liquidity Check
                        </span>
                        <span className="text-white font-bold text-lg">
                          {formatComparisonCurrency(strategy.liquidityUsd || strategy.tvl)}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Fees Section */}
                  <div className="bg-white/5 rounded-xl p-4 border border-white/10 mt-auto">
                    <div className="flex items-center gap-2 text-gray-400 text-xs font-semibold uppercase tracking-wider mb-3">
                      <TrendingDown size={14} className="text-red-400" /> Embedded Fees
                    </div>
                    
                    <div className="space-y-3">
                      <div className="flex justify-between items-center">
                        <span className="text-sm text-gray-300">Management</span>
                        <span className="text-sm font-bold text-white bg-white/10 px-2 py-0.5 rounded-md flex items-center gap-1">
                          {bpsToPercent(strategy.managementFeeBps ?? 0).toFixed(2)}<Percent size={10} className="text-gray-400"/>
                        </span>
                      </div>
                      <div className="flex justify-between items-center">
                        <span className="text-sm text-gray-300">Performance</span>
                        <span className="text-sm font-bold text-white bg-white/10 px-2 py-0.5 rounded-md flex items-center gap-1">
                          {bpsToPercent(strategy.performanceFeeBps ?? 0).toFixed(2)}<Percent size={10} className="text-gray-400"/>
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Actions */}
                  <button className="w-full btn-primary py-3 rounded-xl hover:scale-[1.02] transition-transform font-bold tracking-wide mt-2">
                    Select Strategy
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
