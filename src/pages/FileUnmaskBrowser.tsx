import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { CheckCircle2, ChevronLeft, Key, Unlock, UploadCloud, WifiOff } from "lucide-react";
import { PageHeader } from "@/components/layout/PageHeader";
import { Badge, Button, Card, Loading, Message } from "@/components/ui/cheersai-ui";
import {
  fetchRuntimeBatch,
  fetchRuntimeBatches,
  fetchRuntimeExcelArtifactMembers,
  restoreRuntimeArtifact,
  restoreRuntimeExcelArtifact,
} from "@/lib/runtime/client";
import { excelRestoreErrorMessage } from "@/lib/runtime/excelClient";
import { runtimeFormatLabel } from "@/lib/runtime/formatCatalog";
import type {
  RuntimeBatchDetail,
  RuntimeBatchFile,
  RuntimeBatchSummary,
  RuntimeExcelPersistedFile,
} from "@/types/runtime";

/** 安全展示用的文件名/ID：只做控制字符清理，不解释为路径。 */
function safeDisplayName(name: string): string {
  // eslint-disable-next-line no-control-regex
  return name.replace(/[\x00-\x1f\x7f]/g, "");
}

function batchStatusLabel(status: string): string {
  switch (status) {
    case "Running":
      return "处理中";
    case "Completed":
      return "已完成";
    case "CompletedWithErrors":
      return "部分失败";
    case "Failed":
      return "失败";
    default:
      return status;
  }
}

function restorabilityReason(file: RuntimeBatchFile): string | null {
  if (file.status !== "Completed") {
    return "文件尚未处理完成，暂不可反脱敏。";
  }
  if (!file.artifact_id) {
    return "该文件没有可用的处理产物。";
  }
  if (!file.restore_available) {
    return "该文件暂无可用的服务器映射，无法反脱敏。";
  }
  return null;
}

/** 把恢复失败的服务端错误码映射为固定安全文案，不回显原始响应。 */
function restoreErrorMessage(reason: string, code?: string, message?: string): string {
  if (reason === "network") {
    return "当前连不上本地服务，请确认服务已启动后再试。";
  }
  if (reason === "invalid-count") {
    return "恢复结果异常，没有生成任何文件。请稍后再试。";
  }
  switch (code) {
    case "CMAP_MISMATCH":
      return "当前无法恢复：映射数据无效，或与这个文件不匹配。";
    case "NOT_FOUND":
      return "这个处理结果已经不存在，或暂时无法恢复。请返回重新选择。";
    case "INPUT_CORRUPTED":
      return "服务器保存的处理结果已损坏，暂时无法恢复。";
    default:
      return message ?? "恢复没有成功，请稍后再试。";
  }
}

type BatchListState =
  | { kind: "loading" }
  | { kind: "ready"; batches: RuntimeBatchSummary[] }
  | { kind: "error"; message: string };

type DetailState =
  | { kind: "loading" }
  | { kind: "ready"; detail: RuntimeBatchDetail }
  | { kind: "error"; message: string };

type RestoreState =
  | { kind: "idle" }
  | { kind: "restoring" }
  | { kind: "success"; count: number }
  | { kind: "error"; message: string };

export default function FileUnmaskBrowser() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const batchId = searchParams.get("batch_id");
  const artifactId = searchParams.get("artifact_id");

  const [batchListState, setBatchListState] = useState<BatchListState>({ kind: "loading" });
  const [detailState, setDetailState] = useState<DetailState>({ kind: "loading" });
  const [restoreState, setRestoreState] = useState<RestoreState>({ kind: "idle" });
  const restoreGenerationRef = useRef(0);
  const restoreIdentityRef = useRef(`${batchId ?? ""}:${artifactId ?? ""}`);
  // R-closeout (工作包 C): enterprise Excel restore state (Path A/B).
  const [excelRestoreMode, setExcelRestoreMode] = useState<"path_a" | "path_b">("path_a");
  const [excelPassphrase, setExcelPassphrase] = useState("");
  const [excelUserOriginal, setExcelUserOriginal] = useState<File | null>(null);
  const [excelMembers, setExcelMembers] = useState<
    RuntimeExcelPersistedFile[] | "loading" | "error" | undefined
  >(undefined);
  const [excelMembersArtifactId, setExcelMembersArtifactId] = useState<string | null>(null);

  // React 官方「prop 变化时渲染期调整 state」模式：仅当 artifactId 变化时一次性
  // 重置 Excel 恢复会话（清单加载态/口令/用户原件/恢复路径），并记录已处理过的
  // artifactId，避免在 effect 体内同步 setState（react-hooks/set-state-in-effect）。
  if ((artifactId ?? null) !== excelMembersArtifactId) {
    setExcelMembersArtifactId(artifactId ?? null);
    setExcelMembers("loading");
    setExcelPassphrase("");
    setExcelUserOriginal(null);
    setExcelRestoreMode("path_a");
  }

  // 合并后的单 effect：只做异步成员清单 fetch，不在 effect 体内同步 setState。
  useEffect(() => {
    if (!artifactId) return;
    let cancelled = false;
    void fetchRuntimeExcelArtifactMembers(artifactId).then((result) => {
      if (cancelled) return;
      setExcelMembers(result.ok ? result.data.persisted_files : "error");
    });
    return () => {
      cancelled = true;
    };
  }, [artifactId]);

  const invalidateRestore = (identity = "") => {
    restoreGenerationRef.current += 1;
    restoreIdentityRef.current = identity;
    setRestoreState({ kind: "idle" });
  };

  const [previousBatchId, setPreviousBatchId] = useState(batchId);
  if (previousBatchId !== batchId) {
    setPreviousBatchId(batchId);
    setBatchListState({ kind: "loading" });
    setDetailState({ kind: "loading" });
  }

  const currentRestoreIdentity = `${batchId ?? ""}:${artifactId ?? ""}`;
  const [restoreIdentity, setRestoreIdentity] = useState(currentRestoreIdentity);
  if (restoreIdentity !== currentRestoreIdentity) {
    setRestoreIdentity(currentRestoreIdentity);
    setRestoreState({ kind: "idle" });
  }

  useLayoutEffect(() => {
    restoreIdentityRef.current = currentRestoreIdentity;
    return () => { restoreGenerationRef.current += 1; };
  }, [currentRestoreIdentity]);

  useEffect(() => {
    if (batchId) return;
    let cancelled = false;
    void fetchRuntimeBatches().then((result) => {
      if (cancelled) return;
      if (!result.ok) {
        setBatchListState({
          kind: "error",
          message:
            result.reason === "http"
              ? result.message ?? "批次列表加载失败，请稍后重试。"
              : "无法连接本机 Runtime，请确认服务已启动后重试。",
        });
        return;
      }
      setBatchListState({ kind: "ready", batches: result.data.batches });
    });
    return () => {
      cancelled = true;
    };
  }, [batchId]);

  useEffect(() => {
    if (!batchId) return;
    let cancelled = false;
    void fetchRuntimeBatch(batchId).then((result) => {
      if (cancelled) return;
      if (!result.ok) {
        setDetailState({
          kind: "error",
          message:
            result.reason === "http"
              ? result.status === 404
                ? "该批次不存在，请返回重新选择。"
                : result.message ?? "批次详情加载失败，请稍后重试。"
              : "无法连接本机 Runtime，请确认服务已启动后重试。",
        });
        return;
      }
      setDetailState({ kind: "ready", detail: result.data });
    });
    return () => {
      cancelled = true;
    };
    // batchId 变化即视为新一轮候选导航，需要重新验证，因此不依赖 artifactId。
  }, [batchId]);

  const selectBatch = (id: string) => {
    invalidateRestore(`${id}:`);
    setSearchParams({ batch_id: id });
  };

  const selectFile = (id: string, fileArtifactId: string) => {
    invalidateRestore(`${id}:${fileArtifactId}`);
    setSearchParams({ batch_id: id, artifact_id: fileArtifactId });
  };

  const backToBatchList = () => {
    invalidateRestore();
    setSearchParams({});
  };

  const backToFileList = () => {
    invalidateRestore(`${batchId ?? ""}:`);
    if (batchId) setSearchParams({ batch_id: batchId });
  };

  const startRestore = async (file: RuntimeBatchFile) => {
    if (!file.artifact_id || restoreState.kind === "restoring") return;
    const requestGeneration = restoreGenerationRef.current;
    const requestIdentity = `${batchId ?? ""}:${file.artifact_id}`;
    setRestoreState({ kind: "restoring" });
    const result = await restoreRuntimeArtifact(file.artifact_id, file.display_name);
    if (
      requestGeneration !== restoreGenerationRef.current ||
      requestIdentity !== restoreIdentityRef.current
    ) {
      return;
    }
    if (!result.ok) {
      setRestoreState({
        kind: "error",
        message: restoreErrorMessage(
          result.reason,
          "code" in result ? result.code : undefined,
          "message" in result ? result.message : undefined
        ),
      });
      return;
    }
    setRestoreState({ kind: "success", count: result.count });
  };

  const startExcelRestore = async (file: RuntimeBatchFile) => {
    if (!file.artifact_id || restoreState.kind === "restoring") return;
    if (!excelPassphrase.trim()) {
      setRestoreState({ kind: "error", message: "请输入解密口令后再试。" });
      return;
    }
    if (excelRestoreMode === "path_b" && !excelUserOriginal) {
      setRestoreState({ kind: "error", message: "路径 B 需要上传用户原件，请选择文件后再试。" });
      return;
    }
    const requestGeneration = restoreGenerationRef.current;
    const requestIdentity = `${batchId ?? ""}:${file.artifact_id}`;
    setRestoreState({ kind: "restoring" });
    const result = await restoreRuntimeExcelArtifact(file.artifact_id, file.display_name, {
      mode: excelRestoreMode,
      passphrase: excelPassphrase,
      userOriginal: excelRestoreMode === "path_b" ? excelUserOriginal ?? undefined : undefined,
    });
    if (
      requestGeneration !== restoreGenerationRef.current ||
      requestIdentity !== restoreIdentityRef.current
    ) {
      return;
    }
    if (!result.ok) {
      setRestoreState({
        kind: "error",
        message: excelRestoreErrorMessage(
          result.reason,
          "code" in result ? result.code : undefined,
          "message" in result ? result.message : undefined
        ),
      });
      return;
    }
    setExcelPassphrase("");
    setExcelUserOriginal(null);
    setRestoreState({ kind: "success", count: result.count });
  };

  // 步骤一：未指定 batch_id，展示批次选择列表（只做单次汇总请求，不逐批详情预取）。
  if (!batchId) {
    return (
      <div className="flex flex-col h-full">
        <PageHeader
          title="反脱敏"
          description="先选择一个已完成的批次，再从中挑选可恢复的文件。映射数据始终只保留在本地服务内。"
        />
        <div className="flex-1 overflow-auto p-6 space-y-4">
          {batchListState.kind === "loading" && <Loading text="正在加载批次列表…" />}
          {batchListState.kind === "error" && (
            <Message type="error">
              <div className="flex items-center justify-between gap-4">
                <span className="inline-flex items-center gap-2">
                  <WifiOff className="w-4 h-4" />
                  {batchListState.message}
                </span>
              </div>
            </Message>
          )}
          {batchListState.kind === "ready" && (
            <Card className="overflow-hidden">
              {batchListState.batches.length === 0 ? (
                <div className="p-10 text-center text-gray-500">还没有可恢复的批次。请先在“文件脱敏”里完成一次处理。</div>
              ) : (
                <table className="w-full text-sm">
                  <thead className="bg-gray-50 text-left text-gray-500">
                    <tr>
                      <th className="px-4 py-2">批次 ID</th>
                      <th className="px-4 py-2">状态</th>
                      <th className="px-4 py-2">完成/总数</th>
                      <th className="px-4 py-2" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {batchListState.batches.map((batch) => (
                      <tr key={batch.batch_id} className="hover:bg-gray-50">
                        <td className="px-4 py-3 font-mono text-xs text-gray-700" title={batch.batch_id}>
                          {batch.batch_id.slice(0, 8)}
                        </td>
                        <td className="px-4 py-3">
                          <Badge variant={batch.status === "Completed" ? "success" : "info"}>
                            {batchStatusLabel(batch.status)}
                          </Badge>
                        </td>
                        <td className="px-4 py-3">
                          {batch.completed_count}/{batch.file_count}
                        </td>
                        <td className="px-4 py-3">
                          <Button variant="secondary" size="sm" onClick={() => selectBatch(batch.batch_id)}>
                            选择
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Card>
          )}
        </div>
      </div>
    );
  }

  if (detailState.kind === "loading") {
    return (
      <div className="flex flex-col h-full">
        <PageHeader title="反脱敏" description="正在核对你选择的批次和文件..." />
        <div className="flex-1 overflow-auto p-6">
          <Loading text="正在核对..." />
        </div>
      </div>
    );
  }

  if (detailState.kind === "error") {
    return (
      <div className="flex flex-col h-full">
        <PageHeader
          title="反脱敏"
          actions={
            <Button variant="secondary" size="sm" icon={ChevronLeft} onClick={backToBatchList}>
              返回批次列表
            </Button>
          }
        />
        <div className="flex-1 overflow-auto p-6">
          <Message type="error">{detailState.message}</Message>
        </div>
      </div>
    );
  }

  const { detail } = detailState;

  // 步骤二：已选批次但未选文件（或 query 中的 artifact_id 未通过验证）——
  // 展示该批次内的文件供选择，只允许挑选校验通过的可恢复文件。
  const selectedFile = artifactId
    ? detail.files.find((file) => file.artifact_id === artifactId)
    : undefined;
  const verified = Boolean(
    selectedFile &&
      selectedFile.artifact_id === artifactId &&
      selectedFile.status === "Completed" &&
      selectedFile.restore_available === true
  );

  if (!artifactId || !verified) {
    return (
      <div className="flex flex-col h-full">
        <PageHeader
          title="反脱敏"
          description={`批次 ${detail.batch.batch_id.slice(0, 8)}：选择一个可恢复的文件`}
          actions={
            <Button variant="secondary" size="sm" icon={ChevronLeft} onClick={backToBatchList}>
              返回批次列表
            </Button>
          }
        />
        <div className="flex-1 overflow-auto p-6 space-y-4">
          {artifactId && !verified && (
            <Message type="warning">
              指定的文件未通过校验，无法直接恢复：
              {selectedFile ? restorabilityReason(selectedFile) : "该文件不存在于此批次中，请重新选择。"}
            </Message>
          )}
          <Card className="overflow-hidden">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-left text-gray-500">
                <tr>
                  <th className="px-4 py-2">文件</th>
                  <th className="px-4 py-2">格式</th>
                  <th className="px-4 py-2">状态</th>
                  <th className="px-4 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {detail.files.map((file) => {
                  const reason = restorabilityReason(file);
                  return (
                    <tr key={file.file_id}>
                      <td className="px-4 py-3">
                        <div className="font-medium text-gray-900 break-all">
                          {safeDisplayName(file.display_name)}
                        </div>
                        {reason && <div className="mt-1 text-xs text-gray-400">{reason}</div>}
                      </td>
                      <td className="px-4 py-3">{runtimeFormatLabel(file.input_format)}</td>
                      <td className="px-4 py-3">
                        <Badge variant={file.status === "Completed" ? "success" : "info"}>
                          {file.status === "Completed" ? "已完成" : file.status}
                        </Badge>
                      </td>
                      <td className="px-4 py-3">
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={reason !== null}
                          onClick={() => file.artifact_id && selectFile(detail.batch.batch_id, file.artifact_id)}
                        >
                          选择
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </Card>
        </div>
      </div>
    );
  }

  // 步骤三：已校验通过的文件，等待用户明确点击后才发起恢复请求。
  const file = selectedFile as RuntimeBatchFile;
  const isExcelArtifact = file.artifact_kind === "excel_bundle_manifest";
  const hasEncryptedSource =
    Array.isArray(excelMembers) &&
    excelMembers.some((member) => member.kind === "encrypted_source");
  const excelMembersReady = Array.isArray(excelMembers);

  return (
    <div className="flex flex-col h-full">
      <PageHeader
        title="反脱敏"
        description={
          isExcelArtifact
            ? "企业 Excel 恢复：口令只存在于本次请求，服务器按产物清单核验材料。"
            : "服务器使用内部映射恢复原始内容；本页不显示、不上传、不下载映射或口令。"
        }
        actions={
          <Button variant="secondary" size="sm" icon={ChevronLeft} onClick={backToFileList}>
            返回文件列表
          </Button>
        }
      />
      <div className="flex-1 overflow-auto p-6">
        <div className="max-w-2xl mx-auto space-y-6">
          <Card className="p-5">
            <div className="flex items-center gap-3 mb-2">
              <Unlock className="w-5 h-5 text-primary" />
              <h2 className="text-base font-semibold text-gray-900">待恢复文件</h2>
            </div>
            <p className="text-sm text-gray-700 break-all">{safeDisplayName(file.display_name)}</p>
            <p className="mt-1 text-xs text-gray-500">
              格式：{runtimeFormatLabel(file.input_format)} · 脱敏实体数：{file.masked_entity_count ?? "—"}
            </p>
          </Card>

          {restoreState.kind === "error" && <Message type="error">{restoreState.message}</Message>}

          {restoreState.kind === "success" ? (
            <Card className="p-5 border-green-200 bg-green-50">
              <div className="flex items-start gap-3">
                <CheckCircle2 className="w-5 h-5 text-green-600 flex-shrink-0 mt-0.5" />
                <div>
                  <p className="text-sm font-medium text-green-900">反脱敏成功</p>
                  <p className="text-sm text-green-700 mt-1">已恢复 {restoreState.count} 处，已开始下载。</p>
                </div>
              </div>
            </Card>
          ) : isExcelArtifact ? (
            excelMembers === "loading" ? (
              <Card className="p-5">
                <Loading text="正在核对产物清单…" />
              </Card>
            ) : excelMembers === "error" || !excelMembersReady ? (
              <Card className="p-5">
                <Message type="error">
                  产物清单加载失败，暂时无法恢复。请返回文件列表后重新选择。
                </Message>
              </Card>
            ) : (
              <Card className="p-5 space-y-4">
                <div className="flex items-center gap-2">
                  <Key className="w-4 h-4 text-gray-500" />
                  <span className="text-sm font-medium text-gray-900">恢复路径</span>
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={!hasEncryptedSource}
                    onClick={() => setExcelRestoreMode("path_a")}
                    className={`flex-1 rounded-lg border px-3 py-2 text-sm ${
                      excelRestoreMode === "path_a"
                        ? "border-primary bg-primary/5 text-primary"
                        : hasEncryptedSource
                          ? "border-gray-200 text-gray-700 hover:bg-gray-50"
                          : "border-gray-200 text-gray-400 cursor-not-allowed"
                    }`}
                  >
                    路径 A：加密源
                    {!hasEncryptedSource && (
                      <span className="block text-xs text-gray-400">未保留加密源</span>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => setExcelRestoreMode("path_b")}
                    className={`flex-1 rounded-lg border px-3 py-2 text-sm ${
                      excelRestoreMode === "path_b"
                        ? "border-primary bg-primary/5 text-primary"
                        : "border-gray-200 text-gray-700 hover:bg-gray-50"
                    }`}
                  >
                    路径 B：用户原件
                  </button>
                </div>

                {excelRestoreMode === "path_b" && (
                  <label className="block">
                    <span className="text-xs text-gray-500">用户原件（与脱敏前文件完全一致）</span>
                    <span className="mt-1 flex items-center gap-2 rounded-lg border border-dashed border-gray-300 px-3 py-2 text-sm text-gray-600 hover:bg-gray-50 cursor-pointer">
                      <UploadCloud className="w-4 h-4" />
                      {excelUserOriginal ? excelUserOriginal.name : "选择用户原件文件"}
                    </span>
                    <input
                      type="file"
                      className="hidden"
                      onChange={(event) => setExcelUserOriginal(event.target.files?.[0] ?? null)}
                    />
                  </label>
                )}

                <label className="block">
                  <span className="text-xs text-gray-500">解密口令</span>
                  <input
                    type="password"
                    value={excelPassphrase}
                    onChange={(event) => setExcelPassphrase(event.target.value)}
                    placeholder="输入创建映射时使用的口令"
                    className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                  />
                </label>

                <Button
                  variant="primary"
                  size="lg"
                  className="w-full"
                  icon={Unlock}
                  loading={restoreState.kind === "restoring"}
                  onClick={() => void startExcelRestore(file)}
                >
                  {restoreState.kind === "restoring" ? "正在恢复…" : "开始反脱敏"}
                </Button>
              </Card>
            )
          ) : (
            <Button
              variant="primary"
              size="lg"
              className="w-full"
              icon={Unlock}
              loading={restoreState.kind === "restoring"}
              onClick={() => void startRestore(file)}
            >
              {restoreState.kind === "restoring" ? "正在恢复…" : "开始反脱敏"}
            </Button>
          )}

          <Button variant="secondary" size="sm" onClick={() => navigate("/files")}>
            返回文件管理
          </Button>
        </div>
      </div>
    </div>
  );
}
