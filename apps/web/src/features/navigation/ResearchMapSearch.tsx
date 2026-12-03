import { useEffect, useMemo, useRef, useState } from "react";
import {
  RESEARCH_SEARCH_MAX_SCOPE_NODE_IDS,
  RESEARCH_SEARCH_QUERY_MAX_CHARACTERS,
  type ResearchSearchMatch,
  type ResearchSearchResponse,
} from "@clew/capture-contracts";
import { apiErrorCopy } from "../../api/errors";
import { useServices } from "../../app/services";
import { Button, Input } from "../../components/ui";
import type { MapSearchScene } from "./research-map-ui-state";

interface ResearchMapSearchProps {
  search?: MapSearchScene;
  insideNodeIds: readonly string[];
  forkNodeIds?: ReadonlySet<string>;
  onSearchChange: (search: MapSearchScene | undefined) => void;
  onRevealNode: (nodeId: string) => void;
  onOpenMatch: (nodeId: string, match: ResearchSearchMatch) => void;
}

const fieldLabels: Partial<Record<ResearchSearchMatch["field"], string>> = {
  "node-title": "节点标题",
  "user-question": "你的问题",
  "ai-body": "AI 正文",
  "import-body": "导入资料",
};

export function ResearchMapSearch({
  search,
  insideNodeIds,
  forkNodeIds,
  onSearchChange,
  onRevealNode,
  onOpenMatch,
}: ResearchMapSearchProps) {
  const { api } = useServices();
  const [draft, setDraft] = useState(search?.query ?? "");
  const [response, setResponse] = useState<ResearchSearchResponse | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const insideKey = useMemo(() => [...insideNodeIds].sort().join("\0"), [insideNodeIds]);
  // Beyond the contract cap the scope set can no longer be shipped verbatim;
  // searching must keep working, so grouping degrades instead of failing.
  const boundedInsideNodeIds = useMemo(
    () => insideNodeIds.length <= RESEARCH_SEARCH_MAX_SCOPE_NODE_IDS ? [...insideNodeIds] : undefined,
    [insideKey],
  );

  useEffect(() => setDraft(search?.query ?? ""), [search?.query]);

  useEffect(() => {
    if (!search?.query) {
      setResponse(null);
      setError(null);
      setLoading(false);
      return;
    }
    let stale = false;
    setLoading(true);
    setError(null);
    api.searchResearch({ query: search.query, ...(boundedInsideNodeIds ? { insideNodeIds: [...boundedInsideNodeIds] } : {}) }).then(
      (next) => {
        if (!stale) {
          setResponse(next);
          setLoading(false);
          const matchedNodeIds = [...new Set(next.groups.flatMap((group) => group.nodes.map((node) => node.nodeId)))];
          if (matchedNodeIds.join("\u0000") !== (search.matchedNodeIds ?? []).join("\u0000")) {
            onSearchChange({ ...search, matchedNodeIds });
          }
        }
      },
      (nextError) => {
        if (!stale) {
          setError(nextError);
          setLoading(false);
        }
      },
    );
    return () => { stale = true; };
  }, [api, insideKey, retryNonce, search?.query, boundedInsideNodeIds]);

  const submit = () => {
    const query = draft.trim();
    if (!query) {
      onSearchChange(undefined);
      inputRef.current?.focus();
      return;
    }
    if (query === search?.query) setRetryNonce((value) => value + 1);
    else onSearchChange({ query });
  };

  const groups = response?.groups ?? [];
  const resultCount = groups.reduce((total, group) => total + group.nodes.length, 0);

  return (
    <section className="map-search" aria-labelledby="map-search-title">
      <h2 id="map-search-title" className="sr-only">搜索研究内容</h2>
      <p className="map-search__lead">同时查标题、问题和已完成的对话正文；当前地图范围内外会分开显示。</p>
      <form className="map-search__form" role="search" onSubmit={(event) => { event.preventDefault(); submit(); }}>
        <label className="sr-only" htmlFor="research-map-search-input">搜索全部研究内容</label>
        <Input
          ref={inputRef}
          id="research-map-search-input"
          type="search"
          size="sm"
          className="map-search__input"
          maxLength={RESEARCH_SEARCH_QUERY_MAX_CHARACTERS}
          value={draft}
          placeholder="输入关键词查找节点或正文…"
          onChange={(event) => setDraft(event.target.value)}
        />
        <Button type="submit" variant="primary" size="sm">搜索</Button>
        {search ? (
          <Button type="button" variant="secondary" size="sm" onClick={() => onSearchChange(undefined)}>
            清除
          </Button>
        ) : null}
      </form>

      {loading ? <p className="map-search__status" role="status">正在查找当前完整内容…</p> : null}
      {error ? (
        <div className="map-search__status map-search__status--error" role="alert">
          <span>{apiErrorCopy(error).body}</span>
          <Button type="button" variant="secondary" size="sm" onClick={() => setRetryNonce((value) => value + 1)}>重试</Button>
        </div>
      ) : null}
      {!loading && !error && response ? (
        <div className="map-search__results">
          <div className="map-search__result-summary" aria-live="polite">
            <strong>{resultCount ? `找到 ${resultCount} 个相关节点` : "没有找到相关内容"}</strong>
            <span>关键词搜索</span>
          </div>
          {groups.map((group) => (
            <section key={group.scope} className="map-search__group" aria-labelledby={`search-${group.scope}`}>
              <h3 id={`search-${group.scope}`}>{group.scope === "inside-current-scope" ? "当前地图范围" : "范围外相关内容"}</h3>
              {group.scope === "outside-current-scope" ? <p>定位结果不会清除或修改你当前的地图筛选。</p> : null}
              <ul>
                {group.nodes.map((node) => {
                  const isFork = forkNodeIds?.has(node.nodeId) ?? false;
                  return (
                    <li key={node.nodeId} className={search?.selectedNodeId === node.nodeId ? "map-search__result map-search__result--selected" : "map-search__result"}>
                      <button type="button" className="map-search__node" aria-pressed={search?.selectedNodeId === node.nodeId} onClick={() => onRevealNode(node.nodeId)}>
                        <span className="map-search__node-title">
                          <strong>{node.nodeLabel}</strong>
                          {isFork ? <span className="map-search__fork-badge">⑂ 分支</span> : null}
                        </span>
                        <span className="map-search__locate">在图谱中定位</span>
                      </button>
                      <div className="map-search__matches" role="group" aria-label={`${node.nodeLabel} 的命中位置`}>
                        {node.matches.map((match, index) => {
                          const sameFieldTotal = node.matches.filter((candidate) => candidate.field === match.field).length;
                          const sameFieldIndex = node.matches.slice(0, index + 1).filter((candidate) => candidate.field === match.field).length;
                          const label = `打开 ${fieldLabels[match.field] ?? "内容"}${sameFieldTotal > 1 ? `第 ${sameFieldIndex} 处` : ""}`;
                          return (
                            <button key={`${match.field}:${JSON.stringify(match.locator)}`} type="button" onClick={() => onOpenMatch(node.nodeId, match)}>
                              <span className="map-search__match-action">{label}</span>
                              <span className="map-search__match-preview">{match.preview}</span>
                            </button>
                          );
                        })}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      ) : null}
    </section>
  );
}
