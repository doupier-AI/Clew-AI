import { resolveComposerPreferencesWithCapability, thinkingIsEnabled, DEFAULT_COMPOSER_PREFERENCES, type ComposerPreferences, type ResearchSessionRecord } from "@clew/capture-contracts";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { apiErrorCopy, isUnauthorized } from "../../api/errors";
import { sessionEntryPath, stableNodePath } from "../../app/paths";
import { useServices } from "../../app/services";
import { SiteFooter } from "../../components/SiteFooter";
import { Button } from "../../components/ui";
import { SessionGate } from "../auth/LocalSession";
import { SESSION_READY_EVENT } from "../auth/session-event";
import { useSiteRuntime } from "../auth/WebsiteSession";
import { websiteStorageKey } from "../auth/website-session";
import { DirectChatComposer } from "../chat-composer/DirectChatComposer";
import { importUploadErrorCopy, resolveImportMimeType, validateImportFile } from "../imports/import-file";
import { notifySessionsChanged, SESSIONS_CHANGED_EVENT } from "../navigation/session-events";
import { formatRelativeTime } from "./format";
import { ModelStatusIndicator } from "./ModelStatusIndicator";
import { useAiRouteConfiguration } from "./useAiRouteConfiguration";
import { usePageActive } from "./usePageActive";

const pendingKey = () => websiteStorageKey("clew.web.start-chat");
type FirstQuestion = { content: string; preferences: ComposerPreferences };
type PendingChat = { key: string; question: FirstQuestion };

function readPendingChat(): PendingChat | undefined {
  try { return JSON.parse(sessionStorage.getItem(pendingKey()) ?? "null") ?? undefined; } catch { return undefined; }
}

export function StartPage() {
  const { api } = useServices();
  const { icpNumber, psbRecord } = useSiteRuntime();
  const navigate = useNavigate();
  const pageActive = usePageActive();
  const [restored] = useState(readPendingChat);
  const pending = useRef(restored);

  const creatingRef = useRef(false);
  const creationKeyRef = useRef(globalThis.crypto.randomUUID());
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [authError, setAuthError] = useState<unknown>(null);
  const [preferences, setPreferences] = useState<ComposerPreferences>(restored?.question.preferences ?? { ...DEFAULT_COMPOSER_PREFERENCES });
  const [preferencesSaving, setPreferencesSaving] = useState(false);
  const webSearchCapability = useAiRouteConfiguration("chat", preferences.modelSelection);
  const routeThinkingCapability = webSearchCapability.kind === "ready" ? webSearchCapability.route.thinkingCapability : undefined;
  const effectivePreferences: ComposerPreferences =
    preferences.thinking === undefined && routeThinkingCapability
      ? resolveComposerPreferencesWithCapability(preferences, routeThinkingCapability)
      : preferences;
  const [dragActive, setDragActive] = useState(false);
  const pendingImportRef = useRef<{ file: File; uploadKey: string } | null>(null);

  const [recentSessions, setRecentSessions] = useState<ResearchSessionRecord[]>([]);
  const [knowledgeCount, setKnowledgeCount] = useState<number | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  useEffect(() => {
    const refresh = () => setReloadNonce((n) => n + 1);
    window.addEventListener(SESSION_READY_EVENT, refresh);
    window.addEventListener(SESSIONS_CHANGED_EVENT, refresh);
    return () => {
      window.removeEventListener(SESSION_READY_EVENT, refresh);
      window.removeEventListener(SESSIONS_CHANGED_EVENT, refresh);
    };
  }, []);

  useEffect(() => {
    let stale = false;
    if (typeof api.listResearchSessions === "function") {
      void api.listResearchSessions({ status: "active" }).then(
        (sessions) => {
          if (!stale) setRecentSessions(sessions.slice(0, 3));
        },
        () => undefined,
      );
    }
    if (typeof api.listMemoryKnowledge === "function") {
      void api.listMemoryKnowledge().then(
        (units) => {
          if (!stale) setKnowledgeCount(units.length);
        },
        () => undefined,
      );
    }
    return () => {
      stale = true;
    };
  }, [api, reloadNonce]);

  if (authError) return <SessionGate onConnected={() => setAuthError(null)} />;

  async function submit(
    content: string,
    submittedPreferences: ComposerPreferences,
    _selectionId?: string,
    _contentSnapshotIds?: readonly string[],
  ): Promise<boolean> {
    if (creatingRef.current) return false;
    creatingRef.current = true;
    setCreating(true);
    setError(null);
    try {
      const question: FirstQuestion = { content, preferences: submittedPreferences };
      const previous = pending.current;
      const command = previous && JSON.stringify(previous.question) === JSON.stringify(question) ? previous : { key: crypto.randomUUID(), question };
      pending.current = command;
      try { sessionStorage.setItem(pendingKey(), JSON.stringify(command)); } catch {}
      const accepted = await api.startDirectChat(content, command.key, submittedPreferences);
      notifySessionsChanged();
      if (!pageActive.current) return false;
      pending.current = undefined;
      try { if (readPendingChat()?.key === command.key) sessionStorage.removeItem(pendingKey()); } catch {}
      navigate(stableNodePath(accepted.session.id));
      return true;
    } catch (cause) {
      if (isUnauthorized(cause)) setAuthError(cause);
      else setError(apiErrorCopy(cause).body);
      return false;
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  }

  async function importFile(file: File, uploadKey: string = globalThis.crypto.randomUUID()): Promise<void> {
    if (creatingRef.current) return;
    const problem = validateImportFile(file.name, file.type, file.size);
    if (problem) { setError(problem); return; }
    const mimeType = resolveImportMimeType(file.name, file.type);
    if (!mimeType) { setError("仅支持 TXT、Markdown、DOCX 和 PDF 文件。"); return; }
    creatingRef.current = true;
    setCreating(true);
    setError(null);
    pendingImportRef.current = { file, uploadKey };
    try {
      const session = await api.createResearchSession(creationKeyRef.current, undefined, preferences.modelSelection);
      const imported = await api.createResearchImport(session.id, file, file.name, mimeType, uploadKey);
      pendingImportRef.current = null;
      notifySessionsChanged();
      if (!pageActive.current) return;
      navigate(stableNodePath(session.id), { state: { importedAttachment: { nodeId: session.id, attachmentId: imported.attachment.id } } });
    } catch (cause) {
      if (isUnauthorized(cause)) setAuthError(cause);
      else setError(`${importUploadErrorCopy(cause)} 可使用同一请求重试，不会重复创建会话或材料。`);
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  }

  return (
    <section className="direct-start">
      <div className="direct-start__content">
        <p className="direct-start__eyebrow">Clew</p>
        <h1 className="direct-start__heading">今天想弄懂什么？</h1>
        <p className="direct-start__subtitle">直接提问、写作、解释或继续一段对话；需要最新资料时，模型会自动按需联网检索。</p>

        <div className="direct-start__card">
          <div className="direct-start__card-top">
            <Link className="direct-start__doc-link" to="/documents/new">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
                <path d="M2.5 3H6.5C7.3 3 8 3.6 8 4.4V13C8 12.4 7.4 12 6.6 12H2.5V3Z" />
                <path d="M13.5 3H9.5C8.7 3 8 3.6 8 4.4V13C8 12.4 8.6 12 9.4 12H13.5V3Z" />
              </svg>
              <span>打开文档阅读</span>
            </Link>
          </div>

          <DirectChatComposer
            draftScope="new"
            disabled={creating}
            externalError={error}
            autoFocus
            preferences={effectivePreferences}
            preferencesSaving={preferencesSaving}
            onPreferencesChange={setPreferences}
            webSearchCapability={webSearchCapability}
            modelControl={
              <ModelStatusIndicator
                variant="composer"
                disabled={creating}
                busy={preferencesSaving}
                onSavingChange={setPreferencesSaving}
                selection={preferences.modelSelection}
                thinking={preferences.thinking}
                onThinkingChange={(thinking) => setPreferences((current) => ({ ...current, thinking, thinkingEnabled: thinkingIsEnabled(thinking) }))}
                onChange={(modelSelection, thinking) => setPreferences((current) => ({
                  ...current,
                  modelSelection,
                  thinking,
                  thinkingEnabled: thinking ? thinkingIsEnabled(thinking) : false,
                }))}
              />
            }
            onSubmit={submit}
            onImportFile={(file) => void importFile(file)}
          />

          <div
            className={`direct-start__import-drop${dragActive ? " direct-start__import-drop--active" : ""}`}
            onDragEnter={(event) => { event.preventDefault(); setDragActive(true); }}
            onDragOver={(event) => event.preventDefault()}
            onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragActive(false); }}
            onDrop={(event) => { event.preventDefault(); setDragActive(false); const file = event.dataTransfer.files[0]; if (file) void importFile(file); }}
          >
            <span>也可以把材料拖到这里；导入不会自动提问或调用模型。</span>
            {pendingImportRef.current && error ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={creating}
                onClick={() => {
                  const pendingUpload = pendingImportRef.current;
                  if (pendingUpload) void importFile(pendingUpload.file, pendingUpload.uploadKey);
                }}
              >
                使用同一请求重试
              </Button>
            ) : null}
          </div>
        </div>

        {(recentSessions.length > 0 || knowledgeCount === 0) ? (
          <div className="direct-start__lower">
            {recentSessions.length > 0 ? (
              <section aria-label="继续学习">
                <h2 className="direct-start__recent-title">继续学习</h2>
                <ul className="direct-start__recent-list">
                  {recentSessions.map((session) => (
                    <li key={session.id} className="direct-start__recent-item">
                      <Link className="direct-start__recent-link" to={sessionEntryPath(session)}>
                        <span className="direct-start__recent-icon" aria-hidden="true">
                          {session.documentId ? (
                            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="square" strokeLinejoin="miter">
                              <path d="M2.5 3H6.5C7.3 3 8 3.6 8 4.4V13C8 12.4 7.4 12 6.6 12H2.5V3Z" />
                              <path d="M13.5 3H9.5C8.7 3 8 3.6 8 4.4V13C8 12.4 8.6 12 9.4 12H13.5V3Z" />
                            </svg>
                          ) : (
                            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="square" strokeLinejoin="miter">
                              <path d="M3 4H13V10.5H7.2L4.2 13V10.5H3V4Z" />
                            </svg>
                          )}
                        </span>
                        <span className="direct-start__recent-name">{session.title}</span>
                        <span className="direct-start__recent-meta">{formatRelativeTime(session.updatedAt)}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            {knowledgeCount === 0 ? (
              <div className="direct-start__empty-stat" aria-label="知识点统计">
                <span className="direct-start__empty-numeral">0</span>
                <span className="direct-start__empty-label">个已沉淀的知识点</span>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
      <SiteFooter icpNumber={icpNumber} psbRecord={psbRecord} className="site-footer--start" />
    </section>
  );
}
