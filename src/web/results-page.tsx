import type { OwnResults, Player, Results } from '../shared/platform.ts';
import { useQuery } from './api.ts';
import { Feedback, LoadingIndicator, Page } from './components.tsx';
import { localResults, mergeResults, outcomeLabels, resultDateFormat } from './results.ts';
import { resultsUrl } from './routes.ts';

function ResultPanel({ data, error, personal, reload }: { data?: Results; error?: string; personal?: boolean; reload?: () => void }) {
  return <div className={personal ? 'personal-results-list' : 'panel listing'}>
    {error && (personal ? <Feedback error={error} /> : <div className="results-error">
      <p role="alert">{error}</p>
      <button className="soft-button" type="button" onClick={reload}>重试读取战绩</button>
    </div>)}
    {!data && !error && <LoadingIndicator message="正在读取战绩…" />}
    {data?.results.length === 0 && <p className={personal ? 'list-empty' : undefined}>暂无对局记录。</p>}
    {data && data.results.length > 0 && <ul className="results-list" tabIndex={0} aria-label="对局记录">
      {data.results.map((result) => <li key={result.matchId}>
        <div><strong>{result.gameName}</strong><time dateTime={result.finishedAt}>{resultDateFormat.format(new Date(result.finishedAt))}</time></div>
        <span>{outcomeLabels[result.outcome]}</span>
      </li>)}
    </ul>}
  </div>;
}

export function ResultsPage({ playerId }: { playerId: string }) {
  const query = useQuery<Results>(`/users/${encodeURIComponent(playerId)}/results`);
  const title = query.data ? `${query.data.displayName}的战绩` : '战绩';
  return <Page className="records-page" title={title}><ResultPanel {...query} /></Page>;
}

export function OwnResultsPage({ player }: { player: Player }) {
  const { data, error } = useQuery<OwnResults>('/me/results');
  const local = localResults(player.id);
  const changed = data && data.viewerId !== player.id;
  const visibleResults = !changed && (data || local.length)
    ? { displayName: player.displayName, results: mergeResults(data?.results ?? [], local) }
    : undefined;
  return <Page className="records-page" title="我的战绩" workbench titleAction={player.kind === 'account' && player.resultsPublic
    ? <a className="page-action" href={resultsUrl(player.id)}>公开战绩页</a> : undefined}>
    <div className="personal-results">
      {player.kind === 'account' && !player.resultsPublic && <p className="results-visibility">战绩仅自己可见</p>}
      <ResultPanel data={visibleResults} error={changed ? '当前会话已变化，请重新进入战绩页面。' : error} personal />
    </div>
  </Page>;
}
