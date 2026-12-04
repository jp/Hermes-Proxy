import React from 'react';
import { SEVERITIES, issuesToMarkdown, type Issue, type Severity } from '../../utils/findings';

const MAX_LISTED_OCCURRENCES = 50;

type FindingsViewProps = {
  issues: Issue[];
  reviewedKeys: string[];
  onToggleReviewed: (key: string) => void;
  onInspectEntry: (entryId: string) => void;
  onShowInTraffic: (filter: string) => void;
};

const severityLabel = (severity: Severity) => severity[0].toUpperCase() + severity.slice(1);

function IssueCard({
  issue,
  reviewed,
  expanded,
  onToggleExpanded,
  onToggleReviewed,
  onInspectEntry,
  onShowInTraffic,
}: {
  issue: Issue;
  reviewed: boolean;
  expanded: boolean;
  onToggleExpanded: () => void;
  onToggleReviewed: () => void;
  onInspectEntry: (entryId: string) => void;
  onShowInTraffic: (filter: string) => void;
}) {
  const count = issue.occurrences.length;
  return (
    <div className={`finding-card ${reviewed ? 'reviewed' : ''}`} data-issue-key={issue.key}>
      <button type="button" className="finding-summary" aria-expanded={expanded} onClick={onToggleExpanded}>
        <span className={`pill severity severity-${issue.check.severity}`}>{issue.check.severity}</span>
        <span className="finding-title">{issue.check.title}</span>
        <span className="finding-host" title={issue.host}>
          {issue.host}
        </span>
        {issue.subject && (
          <code className="finding-subject" title={issue.subject}>
            {issue.subject}
          </code>
        )}
        <span className="finding-count">
          {count} request{count === 1 ? '' : 's'}
        </span>
        <i className={`fa-solid fa-chevron-${expanded ? 'up' : 'down'}`} aria-hidden="true"></i>
      </button>
      {expanded && (
        <div className="finding-details">
          <p className="finding-description">{issue.check.description}</p>
          <ul className="finding-occurrences">
            {issue.occurrences.slice(0, MAX_LISTED_OCCURRENCES).map((occurrence, index) => (
              <li key={`${occurrence.entryId}-${index}`}>
                <button
                  type="button"
                  className="finding-occurrence"
                  title="Open this request in Intercept"
                  onClick={() => onInspectEntry(occurrence.entryId)}
                >
                  <span className="finding-occurrence-url">
                    {occurrence.method} {occurrence.url}
                  </span>
                  <span className="finding-evidence">{occurrence.evidence}</span>
                </button>
              </li>
            ))}
          </ul>
          {count > MAX_LISTED_OCCURRENCES && (
            <div className="empty">… and {count - MAX_LISTED_OCCURRENCES} more requests.</div>
          )}
          <div className="finding-actions">
            <button
              type="button"
              className="finding-action-btn"
              onClick={() => onShowInTraffic(`finding:${issue.check.id} host:${issue.host}`)}
            >
              <i className="fa-solid fa-filter" aria-hidden="true"></i> Show in traffic
            </button>
            <button type="button" className="finding-action-btn" onClick={onToggleReviewed}>
              <i className={`fa-solid ${reviewed ? 'fa-rotate-left' : 'fa-check'}`} aria-hidden="true"></i>{' '}
              {reviewed ? 'Reopen' : 'Mark reviewed'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function FindingsView({ issues, reviewedKeys, onToggleReviewed, onInspectEntry, onShowInTraffic }: FindingsViewProps) {
  const [severityFilter, setSeverityFilter] = React.useState<Severity | null>(null);
  const [search, setSearch] = React.useState('');
  const [showReviewed, setShowReviewed] = React.useState(false);
  const [expandedKey, setExpandedKey] = React.useState<string | null>(null);
  const [copyState, setCopyState] = React.useState<'idle' | 'copied' | 'failed'>('idle');

  const reviewed = React.useMemo(() => new Set(reviewedKeys), [reviewedKeys]);
  const openIssues = React.useMemo(() => issues.filter((issue) => !reviewed.has(issue.key)), [issues, reviewed]);
  const counts = React.useMemo(() => {
    const result: Record<Severity, number> = { high: 0, medium: 0, low: 0, info: 0 };
    openIssues.forEach((issue) => {
      result[issue.check.severity] += 1;
    });
    return result;
  }, [openIssues]);

  const visibleIssues = React.useMemo(() => {
    const needle = search.trim().toLowerCase();
    return (showReviewed ? issues : openIssues).filter((issue) => {
      if (severityFilter && issue.check.severity !== severityFilter) return false;
      if (!needle) return true;
      return [issue.check.title, issue.check.id, issue.check.category, issue.host, issue.subject]
        .join(' ')
        .toLowerCase()
        .includes(needle);
    });
  }, [issues, openIssues, showReviewed, severityFilter, search]);

  const handleCopyReport = async () => {
    try {
      await navigator.clipboard.writeText(issuesToMarkdown(visibleIssues));
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
    window.setTimeout(() => setCopyState('idle'), 2000);
  };

  return (
    <div className="app single">
      <section className="panel findings-panel">
        <div className="header">
          <h1>Findings</h1>
          <div className="header-actions">
            <button
              className="icon-btn"
              type="button"
              title="Copy the listed findings as a Markdown report"
              aria-label="Copy report"
              disabled={visibleIssues.length === 0}
              onClick={handleCopyReport}
            >
              <i className={`fa-solid ${copyState === 'copied' ? 'fa-check' : 'fa-clipboard'}`}></i>
            </button>
          </div>
        </div>
        <p className="hint">
          Passive checks on captured traffic: nothing is sent. Most findings are leads to verify by hand, not confirmed
          vulnerabilities. Click a request to open it in Intercept.
          {copyState === 'failed' && ' Could not copy the report to the clipboard.'}
        </p>

        <div className="findings-toolbar">
          <div className="severity-filters" role="group" aria-label="Filter by severity">
            {SEVERITIES.map((severity) => (
              <button
                key={severity}
                type="button"
                className={`severity-chip severity-chip-${severity} ${severityFilter === severity ? 'active' : ''}`}
                aria-pressed={severityFilter === severity}
                onClick={() => setSeverityFilter((current) => (current === severity ? null : severity))}
              >
                {severityLabel(severity)} <strong>{counts[severity]}</strong>
              </button>
            ))}
          </div>
          <input
            className="filter-input findings-search"
            data-find-target
            type="search"
            placeholder="Search findings, hosts, cookies, parameters…"
            aria-label="Search findings"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <label className="setup-checkbox findings-reviewed-toggle">
            <input type="checkbox" checked={showReviewed} onChange={(event) => setShowReviewed(event.target.checked)} />
            Show reviewed ({issues.length - openIssues.length})
          </label>
        </div>

        <div className="findings-list">
          {issues.length === 0 && (
            <div className="empty">No findings yet. Browse the target through the proxy and they will appear here.</div>
          )}
          {issues.length > 0 && visibleIssues.length === 0 && (
            <div className="empty">No findings match the current filters.</div>
          )}
          {visibleIssues.map((issue) => (
            <IssueCard
              key={issue.key}
              issue={issue}
              reviewed={reviewed.has(issue.key)}
              expanded={expandedKey === issue.key}
              onToggleExpanded={() => setExpandedKey((current) => (current === issue.key ? null : issue.key))}
              onToggleReviewed={() => onToggleReviewed(issue.key)}
              onInspectEntry={onInspectEntry}
              onShowInTraffic={onShowInTraffic}
            />
          ))}
        </div>
      </section>
    </div>
  );
}

export default FindingsView;
