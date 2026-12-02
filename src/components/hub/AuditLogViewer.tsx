import React, { useEffect, useState } from 'react';
import { Activity, RefreshCw, Server, Database, CheckCircle2, AlertCircle, Clock, ShieldAlert } from 'lucide-react';
import { getOperatorAuthHeaders } from '../../services/authHeaders';

export interface SystemAuditEvent {
  id: string;
  type: 'publish' | 'ai' | 'upload' | 'system';
  title: string;
  description: string;
  status: 'success' | 'failed' | 'in_progress' | 'info';
  timestamp: string;
  workspaceId?: string;
  meta?: Record<string, unknown>;
}

export const AuditLogViewer: React.FC = () => {
  const [events, setEvents] = useState<SystemAuditEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filterType, setFilterType] = useState<string>('all');
  const [dbStatus, setDbStatus] = useState<{ configured: boolean; reachable: boolean }>({ configured: false, reachable: false });

  const fetchAuditLogs = async () => {
    setLoading(true);
    setError(null);
    try {
      const headers = await getOperatorAuthHeaders();
      const res = await fetch('/api/system/audit-logs', { headers });
      if (!res.ok) {
        throw new Error(`Failed to retrieve audit logs (${res.status})`);
      }
      const data = await res.json();
      setEvents(data.events || []);
      setDbStatus({
        configured: Boolean(data.supabaseConfigured),
        reachable: Boolean(data.supabaseReachable),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load system audit logs.');
      // Provide fallback mock/local operational events if offline
      setEvents([
        {
          id: 'evt_local_init',
          type: 'system',
          title: 'Workspace Initialized',
          description: 'Local operational state and vault loaded successfully.',
          status: 'success',
          timestamp: new Date().toISOString(),
          workspaceId: 'ws-behind-the-release',
        },
      ]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchAuditLogs();
  }, []);

  const filteredEvents = events.filter((e) => {
    if (filterType === 'all') return true;
    return e.type === filterType;
  });

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 bg-[#09090b] border border-zinc-800 rounded-lg p-4">
        <div>
          <div className="flex items-center gap-2">
            <Activity className="w-4 h-4 text-sky-400" />
            <h3 className="text-xs font-semibold text-zinc-100 uppercase tracking-wider">System Audit & Observability Log</h3>
          </div>
          <p className="text-[11px] text-zinc-400 mt-0.5">
            Read-only chronological audit trail of database transactions, publishing dispatches, and AI inference events.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1.5 text-[11px] px-2.5 py-1 rounded bg-zinc-900 border border-zinc-800">
            <Database className="w-3 h-3 text-emerald-400" />
            <span className="text-zinc-300">Supabase:</span>
            <span className={dbStatus.configured && dbStatus.reachable ? 'text-emerald-400 font-medium' : 'text-amber-400 font-medium'}>
              {dbStatus.configured && dbStatus.reachable ? 'Connected & Verified' : 'Local / Standby'}
            </span>
          </div>
          <button
            type="button"
            disabled={loading}
            onClick={fetchAuditLogs}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-200 transition-colors disabled:opacity-50"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      <div className="flex items-center gap-2 border-b border-zinc-800 pb-2">
        {['all', 'publish', 'ai', 'upload', 'system'].map((type) => (
          <button
            key={type}
            type="button"
            onClick={() => setFilterType(type)}
            className={`px-3 py-1 rounded-md text-xs font-medium capitalize transition-colors ${
              filterType === type
                ? 'bg-sky-500/20 text-sky-300 border border-sky-500/30'
                : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900'
            }`}
          >
            {type}
          </button>
        ))}
      </div>

      {error && (
        <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 shrink-0 text-amber-400" />
          <span>{error} (Displaying local operational session events)</span>
        </div>
      )}

      <div className="rounded-lg bg-[#0d0d10] border border-zinc-800 overflow-hidden">
        {loading && events.length === 0 ? (
          <div className="p-8 text-center text-xs text-zinc-400 flex items-center justify-center gap-2">
            <RefreshCw className="w-4 h-4 animate-spin text-sky-400" />
            <span>Retrieving system telemetry and audit records...</span>
          </div>
        ) : filteredEvents.length === 0 ? (
          <div className="p-8 text-center text-xs text-zinc-500">
            No system audit events found matching filter &quot;{filterType}&quot;.
          </div>
        ) : (
          <div className="divide-y divide-zinc-800/60 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-zinc-900/80 text-zinc-400 font-mono text-[10px] uppercase">
                <tr>
                  <th className="px-4 py-2.5">Status</th>
                  <th className="px-4 py-2.5">Type</th>
                  <th className="px-4 py-2.5">Event Title & Details</th>
                  <th className="px-4 py-2.5">Workspace</th>
                  <th className="px-4 py-2.5 text-right">Timestamp</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/40 text-zinc-300">
                {filteredEvents.map((evt) => (
                  <tr key={evt.id} className="hover:bg-zinc-900/40 transition-colors">
                    <td className="px-4 py-3 whitespace-nowrap">
                      {evt.status === 'success' && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                          <CheckCircle2 className="w-3 h-3" /> Success
                        </span>
                      )}
                      {evt.status === 'failed' && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] bg-rose-500/10 text-rose-400 border border-rose-500/20">
                          <AlertCircle className="w-3 h-3" /> Failed
                        </span>
                      )}
                      {evt.status === 'in_progress' && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] bg-sky-500/10 text-sky-400 border border-sky-500/20">
                          <Clock className="w-3 h-3 animate-pulse" /> Active
                        </span>
                      )}
                      {evt.status === 'info' && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] bg-zinc-800 text-zinc-300 border border-zinc-700">
                          <Server className="w-3 h-3" /> Info
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap font-mono text-[11px] uppercase text-zinc-400">
                      {evt.type}
                    </td>
                    <td className="px-4 py-3">
                      <div className="font-semibold text-zinc-100">{evt.title}</div>
                      <div className="text-[11px] text-zinc-400 mt-0.5">{evt.description}</div>
                      {evt.meta && Object.keys(evt.meta).length > 0 && (
                        <div className="mt-1 font-mono text-[10px] text-zinc-500 bg-black/40 px-2 py-1 rounded border border-zinc-800/80 max-w-lg truncate">
                          {JSON.stringify(evt.meta)}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap font-mono text-[11px] text-zinc-400">
                      {evt.workspaceId || 'ws-behind-the-release'}
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap text-right font-mono text-[11px] text-zinc-400">
                      {new Date(evt.timestamp || Date.now()).toLocaleString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
