import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Editor, { type Monaco } from "@monaco-editor/react";
import {
  CheckCircle2,
  ClipboardCopy,
  Copy,
  FileCode2,
  Lock,
  Pencil,
  Play,
  Plus,
  Save,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { apiClient, extractErrorMessage, type Schemas } from "@/lib/api";
import { cn, copyTextToClipboard } from "@/lib/utils";
import { useIsMobile } from "@/lib/useIsMobile";
import {
  disposeSandboxPythonCompletions,
  registerSandboxPythonCompletions,
} from "@/features/preflight/registerSandboxCompletions";
import { useActiveRoles, useAppStore } from "@/stores/appStore";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input, Label } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";

type RuleItem = Schemas["PreflightRuleResponse"];
type ProfileItem = Schemas["PreflightProfileResponse"];
type DryRunResult = Schemas["DryRunResponse"];

const NEW_RULE_TEMPLATE = `"""自定义沙箱预检脚本示例"""


def validate(target, context):
    findings = []
    # 编写纯计算逻辑（仅允许白名单库 re/math/datetime/json/statistics/collections/itertools）
    return findings
`;

export function PreflightStudioPage() {
  const queryClient = useQueryClient();
  const isMobile = useIsMobile();
  const { activePublicationId, resolvedTheme } = useAppStore();
  const roles = useActiveRoles();
  const isChief = roles.has("chief_editor");

  const [mobileScriptPane, setMobileScriptPane] = useState<"rules" | "editor" | "dryrun">("rules");
  const [selectedRuleId, setSelectedRuleId] = useState<string | null>(null);
  const [editorCode, setEditorCode] = useState("");
  const [ruleName, setRuleName] = useState("");
  const [ruleDesc, setRuleDesc] = useState("");
  const [ruleSeverity, setRuleSeverity] = useState<"ERROR" | "WARNING">("ERROR");
  const [dryRunResult, setDryRunResult] = useState<DryRunResult | null>(null);
  const monacoRef = useRef<Monaco | null>(null);

  // Clean up Monaco completion provider and rule models on unmount
  useEffect(() => {
    return () => {
      const monaco = monacoRef.current;
      if (!monaco) return;
      disposeSandboxPythonCompletions(monaco);
      for (const model of monaco.editor.getModels()) {
        if (model.uri.toString().startsWith("sophora://preflight/")) {
          model.dispose();
        }
      }
      monacoRef.current = null;
    };
  }, []);

  // Reset editor selection and dry-run result when switching publication
  useEffect(() => {
    setSelectedRuleId(null);
    setDryRunResult(null);
  }, [activePublicationId]);

  // New rule modal
  const [newRuleOpen, setNewRuleOpen] = useState(false);
  const [nrCode, setNrCode] = useState("");
  const [nrName, setNrName] = useState("");
  const [nrType, setNrType] = useState<"pdf" | "doc">("pdf");

  // Create / Edit profile modal
  const [profileDialogOpen, setProfileDialogOpen] = useState(false);
  const [editingProfileId, setEditingProfileId] = useState<string | null>(null);
  const [pfName, setPfName] = useState("");
  const [pfType, setPfType] = useState<"pdf" | "doc">("pdf");
  const [pfBindings, setPfBindings] = useState<
    Array<{ rule_id: string; severity: "ERROR" | "WARNING"; paramsText: string }>
  >([]);

  const rulesQuery = useQuery({
    queryKey: ["preflight-rules", activePublicationId],
    enabled: Boolean(activePublicationId),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/preflight/rules");
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const profilesQuery = useQuery({
    queryKey: ["preflight-profiles", activePublicationId],
    enabled: Boolean(activePublicationId),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/preflight/profiles");
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const selectedRule: RuleItem | null =
    (rulesQuery.data ?? []).find((r) => r.id === selectedRuleId) ??
    (rulesQuery.data ?? [])[0] ??
    null;

  useEffect(() => {
    if (selectedRule) {
      setSelectedRuleId(selectedRule.id);
      setEditorCode(selectedRule.script_code);
      setRuleName(selectedRule.name);
      setRuleDesc(selectedRule.description ?? "");
      setRuleSeverity(selectedRule.default_severity === "WARNING" ? "WARNING" : "ERROR");
      setDryRunResult(null);
    } else {
      setEditorCode("");
      setRuleName("");
      setRuleDesc("");
      setDryRunResult(null);
    }
  }, [selectedRule?.id]);

  const saveRuleMutation = useMutation({
    mutationFn: async () => {
      if (!selectedRule) throw new Error("未选择规则");
      if (!ruleName.trim()) throw new Error("规则名称不能为空");
      const { data, error } = await apiClient.PATCH("/api/v1/preflight/rules/{rule_id}", {
        params: { path: { rule_id: selectedRule.id } },
        body: {
          name: ruleName.trim(),
          description: ruleDesc.trim() || null,
          script_code: editorCode,
          default_severity: ruleSeverity,
        },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: () => {
      toast.success("规则已通过 AST 安全审计并保存");
      queryClient.invalidateQueries({ queryKey: ["preflight-rules"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const cloneRuleMutation = useMutation({
    mutationFn: async (ruleId: string) => {
      const { data, error } = await apiClient.POST("/api/v1/preflight/rules/{rule_id}/clone", {
        params: { path: { rule_id: ruleId } },
        body: {},
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: (cloned) => {
      toast.success(`已克隆可编辑副本「${cloned.name}」`);
      queryClient.invalidateQueries({ queryKey: ["preflight-rules"] });
      setSelectedRuleId(cloned.id);
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const createRuleMutation = useMutation({
    mutationFn: async () => {
      const { data, error } = await apiClient.POST("/api/v1/preflight/rules", {
        body: {
          code: nrCode.trim(),
          name: nrName.trim(),
          target_type: nrType,
          script_code: NEW_RULE_TEMPLATE,
          default_severity: "ERROR",
        },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: (created) => {
      toast.success(`已新建规则「${created.name}」`);
      setNewRuleOpen(false);
      setNrCode("");
      setNrName("");
      queryClient.invalidateQueries({ queryKey: ["preflight-rules"] });
      setSelectedRuleId(created.id);
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const deleteRuleMutation = useMutation({
    mutationFn: async (ruleId: string) => {
      const { error } = await apiClient.DELETE("/api/v1/preflight/rules/{rule_id}", {
        params: { path: { rule_id: ruleId } },
      });
      if (error) throw new Error(extractErrorMessage(error));
    },
    onSuccess: () => {
      toast.success("自定义规则已删除");
      setSelectedRuleId(null);
      queryClient.invalidateQueries({ queryKey: ["preflight-rules"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const dryRunMutation = useMutation({
    mutationFn: async () => {
      const targetType = selectedRule?.target_type === "doc" ? "doc" : "pdf";
      const { data, error } = await apiClient.POST("/api/v1/preflight/dry-run", {
        body: {
          script_code: editorCode,
          target_type: targetType,
          params: {},
        },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: (res) => {
      setDryRunResult(res);
      if (isMobile) setMobileScriptPane("dryrun");
      if (res.ok) {
        toast.success(
          `无网沙箱试跑完成（${res.elapsed_ms ?? 0}ms），共检出 ${(res.findings ?? []).length} 条记录`
        );
      } else {
        toast.error("试跑拦截或报错，请查看输出面板");
      }
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const handleCopyLLMPrompt = async (targetType: "pdf" | "doc") => {
    const { data, error } = await apiClient.GET("/api/v1/preflight/llm-prompt", {
      params: { query: { target_type: targetType } },
    });
    if (error || !data) {
      toast.error(extractErrorMessage(error));
      return;
    }
    const fullText =
      selectedRule && selectedRule.target_type === targetType
        ? `${data.prompt_text}\n\n## 参考现有模板源码 (${selectedRule.code})\n\`\`\`python\n${selectedRule.script_code}\n\`\`\`\n`
        : data.prompt_text;
    const ok = await copyTextToClipboard(fullText);
    if (ok) {
      toast.success("已复制《沙箱 API 契约与 LLM 编写提示词》到剪贴板，可直接发给外部 AI 生成规则");
    } else {
      toast.error("复制到剪贴板失败，请检查浏览器权限");
    }
  };

  const openCreateProfileDialog = () => {
    setEditingProfileId(null);
    setPfName("");
    setPfType("pdf");
    setPfBindings([]);
    setProfileDialogOpen(true);
  };

  const openEditProfileDialog = (pf: ProfileItem) => {
    setEditingProfileId(pf.id);
    setPfName(pf.name);
    setPfType(pf.target_type === "doc" ? "doc" : "pdf");
    setPfBindings(
      (pf.rules_binding ?? []).map((b) => ({
        rule_id: String(b.rule_id ?? ""),
        severity: b.severity === "WARNING" ? "WARNING" : "ERROR",
        paramsText: JSON.stringify(b.params ?? {}),
      }))
    );
    setProfileDialogOpen(true);
  };

  const saveProfileMutation = useMutation({
    mutationFn: async () => {
      if (!pfName.trim()) {
        throw new Error("请输入方案名称");
      }
      const parsedBindings = pfBindings.map((b) => {
        let params: Record<string, unknown> = {};
        if (b.paramsText.trim()) {
          try {
            const parsed = JSON.parse(b.paramsText);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              throw new Error("参数必须为 JSON 对象");
            }
            params = parsed as Record<string, unknown>;
          } catch {
            const rule = (rulesQuery.data ?? []).find((x) => x.id === b.rule_id);
            throw new Error(`规则「${rule?.name ?? b.rule_id}」的覆写参数 JSON 格式不合法`);
          }
        }
        return { rule_id: b.rule_id, severity: b.severity, params };
      });

      if (editingProfileId) {
        const { data, error } = await apiClient.PATCH("/api/v1/preflight/profiles/{profile_id}", {
          params: { path: { profile_id: editingProfileId } },
          body: {
            name: pfName.trim(),
            rules_binding: parsedBindings,
          },
        });
        if (error || !data) throw new Error(extractErrorMessage(error));
        return { updated: true, data };
      }

      const { data, error } = await apiClient.POST("/api/v1/preflight/profiles", {
        body: {
          name: pfName.trim(),
          target_type: pfType,
          rules_binding: parsedBindings,
        },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return { updated: false, data };
    },
    onSuccess: ({ updated }) => {
      toast.success(updated ? "预检规则方案已更新" : "预检规则方案已创建");
      setProfileDialogOpen(false);
      setEditingProfileId(null);
      setPfName("");
      setPfBindings([]);
      queryClient.invalidateQueries({ queryKey: ["preflight-profiles"] });
      queryClient.invalidateQueries({ queryKey: ["issue-slots"] });
      queryClient.invalidateQueries({ queryKey: ["issue-dashboard"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const deleteProfileMutation = useMutation({
    mutationFn: async (profileId: string) => {
      const { error } = await apiClient.DELETE("/api/v1/preflight/profiles/{profile_id}", {
        params: { path: { profile_id: profileId } },
      });
      if (error) throw new Error(extractErrorMessage(error));
    },
    onSuccess: () => {
      toast.success("方案已删除");
      queryClient.invalidateQueries({ queryKey: ["preflight-profiles"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const toggleRuleInProfile = (ruleId: string) => {
    setPfBindings((prev) =>
      prev.some((b) => b.rule_id === ruleId)
        ? prev.filter((b) => b.rule_id !== ruleId)
        : [...prev, { rule_id: ruleId, severity: "ERROR", paramsText: "{}" }]
    );
  };

  const rulesListPanel = (
    <>
      <div className="py-2.5 px-3.5 border-b border-border shrink-0">
        <div className="text-sm font-semibold">规则脚本清单</div>
        <div className="text-xs text-muted-foreground">
          官方预置只读 · 点击克隆即可自定义
        </div>
      </div>
      <div className="flex-1 divide-y divide-border overflow-y-auto">
        {(rulesQuery.data ?? []).map((rule) => (
          <button
            key={rule.id}
            type="button"
            onClick={() => {
              setSelectedRuleId(rule.id);
              if (isMobile) setMobileScriptPane("editor");
            }}
            className={cn(
              "w-full text-left p-3 hover:bg-secondary/50 transition-colors cursor-pointer space-y-1",
              selectedRule?.id === rule.id && "bg-accent/70 border-l-2 border-primary"
            )}
          >
            <div className="flex items-center justify-between gap-1">
              <span className="text-sm font-semibold truncate">{rule.name}</span>
              {rule.is_builtin ? (
                <Lock className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
              ) : (
                <Badge variant="default" className="text-xs px-1.5 py-0 shrink-0">
                  自定义
                </Badge>
              )}
            </div>
            <div className="flex items-center justify-between text-xs font-mono text-muted-foreground">
              <span className="truncate">{rule.code}</span>
              <span className="uppercase shrink-0 ml-1">{rule.target_type}</span>
            </div>
          </button>
        ))}
      </div>
    </>
  );

  const ruleEditorPanel = selectedRule ? (
    <>
      <div className="p-3 border-b border-border space-y-2.5 shrink-0">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0 flex-wrap">
            <Badge variant={selectedRule.is_builtin ? "secondary" : "default"}>
              {selectedRule.is_builtin ? "官方只读基准模板" : "本刊自定义脚本"}
            </Badge>
            <Badge variant="outline" className="font-mono text-xs">
              {selectedRule.target_type.toUpperCase()}
            </Badge>
            <span className="text-sm font-mono text-muted-foreground truncate">
              {selectedRule.code}
            </span>
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            {isChief && (
              <Button
                size="sm"
                variant="outline"
                className="h-8 text-xs"
                onClick={() => cloneRuleMutation.mutate(selectedRule.id)}
                disabled={cloneRuleMutation.isPending}
              >
                <Copy className="h-3.5 w-3.5" /> 克隆自定义
              </Button>
            )}
            <Button
              size="sm"
              variant="secondary"
              className="h-8 text-xs"
              onClick={() => dryRunMutation.mutate()}
              disabled={dryRunMutation.isPending}
            >
              <Play className="h-3.5 w-3.5" />{" "}
              {dryRunMutation.isPending ? "试跑中..." : "沙箱试跑"}
            </Button>
            {isChief && !selectedRule.is_builtin && (
              <>
                <Button
                  size="sm"
                  className="h-8 text-xs"
                  onClick={() => saveRuleMutation.mutate()}
                  disabled={saveRuleMutation.isPending}
                >
                  <Save className="h-3.5 w-3.5" /> 保存
                </Button>
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-8 w-8 text-destructive"
                  title="删除自定义规则"
                  aria-label={`删除规则 ${selectedRule.name}`}
                  onClick={() => {
                    if (window.confirm(`确定删除自定义规则「${selectedRule.name}」吗？`)) {
                      deleteRuleMutation.mutate(selectedRule.id);
                    }
                  }}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </>
            )}
          </div>
        </div>

        {!selectedRule.is_builtin && isChief ? (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <Input
              className="sm:col-span-2 h-9 text-sm"
              value={ruleName}
              onChange={(e) => setRuleName(e.target.value)}
              placeholder="规则名称"
            />
            <select
              value={ruleSeverity}
              onChange={(e) => setRuleSeverity(e.target.value as "ERROR" | "WARNING")}
              className="h-9 rounded-md border border-input bg-card px-2 text-sm"
            >
              <option value="ERROR">默认阻断 (ERROR)</option>
              <option value="WARNING">默认警告 (WARNING)</option>
            </select>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">{selectedRule.description}</p>
        )}
      </div>

      <div className="flex-1 min-h-[260px]">
        <Editor
          height="100%"
          path={`sophora://preflight/${selectedRule.id}.py`}
          defaultLanguage="python"
          theme={resolvedTheme === "dark" ? "vs-dark" : "vs"}
          value={editorCode}
          beforeMount={(monaco) => {
            monacoRef.current = monaco;
            registerSandboxPythonCompletions(monaco);
          }}
          onChange={(val) => setEditorCode(val ?? "")}
          options={{
            readOnly: selectedRule.is_builtin || !isChief,
            automaticLayout: true,
            minimap: { enabled: false },
            fontSize: isMobile ? 13 : 14,
            fontFamily: "Consolas, 'SF Mono', Menlo, monospace",
            scrollBeyondLastLine: false,
            wordWrap: "on",
            padding: { top: 12 },
            suggestOnTriggerCharacters: true,
            quickSuggestions: { other: true, comments: false, strings: false },
          }}
        />
      </div>
    </>
  ) : (
    <div className="flex-1 flex items-center justify-center text-sm text-muted-foreground p-6">
      请选择规则查看源码
    </div>
  );

  const dryRunPanel = (
    <>
      <div className="py-2.5 px-3.5 border-b border-border shrink-0">
        <div className="text-sm font-semibold">无网沙箱试跑输出</div>
        <div className="text-xs text-muted-foreground">
          内置含缺陷样本（跨图跳读 / RGB低清 / 缺出血 / 空白页）即时验证
        </div>
      </div>
      <div className="flex-1 p-3.5 space-y-3 overflow-y-auto">
        {!dryRunResult ? (
          <div className="py-12 text-center text-sm text-muted-foreground space-y-2">
            <Play className="h-6 w-6 mx-auto opacity-40" />
            <div>点击「沙箱试跑」在隔离 Docker 容器中实测当前代码</div>
          </div>
        ) : (
          <>
            <div className="flex items-center justify-between text-sm">
              <Badge variant={dryRunResult.ok ? "success" : "destructive"}>
                {dryRunResult.ok ? "执行成功" : "拦截 / 报错"}
              </Badge>
              <span className="tabular-nums text-xs text-muted-foreground">
                耗时 {dryRunResult.elapsed_ms} ms
              </span>
            </div>

            {(dryRunResult.ast_errors ?? []).length > 0 && (
              <div className="rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 p-3 space-y-1">
                <div className="text-sm font-semibold text-red-700 dark:text-red-300 flex items-center gap-1">
                  <ShieldAlert className="h-4 w-4" /> AST 安全拦截
                </div>
                {(dryRunResult.ast_errors ?? []).map((e, i) => (
                  <div key={i} className="text-xs text-red-700 dark:text-red-300">
                    • {e}
                  </div>
                ))}
              </div>
            )}

            {dryRunResult.runtime_error && (
              <div className="rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 p-3 text-xs font-mono text-red-700 dark:text-red-300 break-all">
                {dryRunResult.runtime_error}
              </div>
            )}

            {dryRunResult.ok && (dryRunResult.findings ?? []).length === 0 && (
              <div className="rounded-lg bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900 p-3 text-sm text-emerald-800 dark:text-emerald-300 flex items-center gap-1.5">
                <CheckCircle2 className="h-4 w-4" /> 试跑零告警通过
              </div>
            )}

            <div className="space-y-2">
              {(dryRunResult.findings ?? []).map((f, idx) => (
                <div
                  key={idx}
                  className={cn(
                    "rounded-lg border p-3 text-sm space-y-1",
                    f.level === "ERROR"
                      ? "border-red-200 bg-red-50/70 dark:border-red-900/60 dark:bg-red-950/30"
                      : "border-amber-200 bg-amber-50/70 dark:border-amber-900/60 dark:bg-amber-950/30"
                  )}
                >
                  <div className="flex items-center justify-between">
                    <Badge variant={f.level === "ERROR" ? "destructive" : "warning"}>
                      {f.level}
                    </Badge>
                    <span className="tabular-nums text-xs text-muted-foreground">
                      {f.location || (f.page ? `P${f.page}` : "")}
                    </span>
                  </div>
                  <div className="font-medium leading-snug">{f.message}</div>
                  {f.suggestion && (
                    <div className="text-xs text-muted-foreground">
                      建议：{f.suggestion}
                    </div>
                  )}
                  {f.bbox && (
                    <div className="text-xs font-mono text-muted-foreground">
                      bbox: [{f.bbox.map((v) => v.toFixed(2)).join(", ")}]
                    </div>
                  )}
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </>
  );

  return (
    <div className="h-full flex flex-col overflow-hidden">
      <Tabs defaultValue="rules" className="flex-1 flex flex-col min-h-0">
        {/* Compact Top Bar with Tabs + LLM Prompt + New Rule */}
        <div className="min-h-12 shrink-0 border-b border-border bg-card/60 px-3 sm:px-4 py-2 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2.5 flex-wrap">
            <h1 className="font-editorial text-lg font-bold">沙箱体检规则引擎</h1>
            <TabsList className="h-auto flex-wrap p-0.5">
              <TabsTrigger value="rules" className="text-sm h-8">
                <FileCode2 className="h-3.5 w-3.5 mr-1" /> 校验脚本 ({(rulesQuery.data ?? []).length})
              </TabsTrigger>
              <TabsTrigger value="profiles" className="text-sm h-8">
                规则方案包 ({(profilesQuery.data ?? []).length})
              </TabsTrigger>
            </TabsList>
          </div>
          <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap shrink-0">
            <Button
              variant="outline"
              size="sm"
              className="h-8 text-sm"
              onClick={() =>
                handleCopyLLMPrompt(selectedRule?.target_type === "doc" ? "doc" : "pdf")
              }
            >
              <ClipboardCopy className="h-3.5 w-3.5" /> 复制 LLM 提示词
            </Button>
            {isChief && (
              <Button size="sm" className="h-8 text-sm" onClick={() => setNewRuleOpen(true)}>
                <Plus className="h-3.5 w-3.5" /> 新建规则
              </Button>
            )}
          </div>
        </div>

        {/* Tab 1: Draggable 3-Pane Python Script Studio (Mobile Segmented Switcher | Desktop 22%:48%:30%) */}
        <TabsContent value="rules" className="flex-1 min-h-0 mt-0 overflow-hidden flex flex-col">
          {isMobile ? (
            <>
              <div className="shrink-0 border-b border-border bg-card px-2.5 py-1.5 grid grid-cols-3 gap-1">
                {[
                  { k: "rules" as const, label: `规则清单 (${(rulesQuery.data ?? []).length})` },
                  { k: "editor" as const, label: "脚本源码" },
                  {
                    k: "dryrun" as const,
                    label: dryRunResult
                      ? `试跑 (${(dryRunResult.findings ?? []).length})`
                      : "试跑输出",
                  },
                ].map((tab) => (
                  <button
                    key={tab.k}
                    type="button"
                    onClick={() => setMobileScriptPane(tab.k)}
                    className={cn(
                      "rounded-md py-1.5 text-sm font-medium transition-colors cursor-pointer",
                      mobileScriptPane === tab.k
                        ? "bg-primary text-primary-foreground shadow-2xs"
                        : "bg-secondary/70 text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
              <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-card">
                {mobileScriptPane === "rules"
                  ? rulesListPanel
                  : mobileScriptPane === "editor"
                    ? ruleEditorPanel
                    : dryRunPanel}
              </div>
            </>
          ) : (
            <ResizablePanelGroup
              storageId="sophora-preflight-split"
              orientation="horizontal"
              className="h-full w-full"
            >
              {/* Left Rule List (default 22%) */}
              <ResizablePanel
                id="pf-rules"
                defaultSize="22%"
                minSize="15%"
                maxSize="35%"
                className="flex flex-col bg-card/60 overflow-hidden"
              >
                {rulesListPanel}
              </ResizablePanel>

              <ResizableHandle />

              {/* Center Monaco Editor (default 48%) */}
              <ResizablePanel
                id="pf-editor"
                defaultSize="48%"
                minSize="30%"
                className="flex flex-col bg-card overflow-hidden"
              >
                {ruleEditorPanel}
              </ResizablePanel>

              <ResizableHandle />

              {/* Right Dry-Run Output Panel (default 30%) */}
              <ResizablePanel
                id="pf-dryrun"
                defaultSize="30%"
                minSize="20%"
                maxSize="46%"
                className="flex flex-col bg-card/70 overflow-hidden"
              >
                {dryRunPanel}
              </ResizablePanel>
            </ResizablePanelGroup>
          )}
        </TabsContent>

        {/* Profiles Tab */}
        <TabsContent value="profiles" className="flex-1 overflow-y-auto p-3.5 sm:p-5 mt-0">
          <Card>
            <CardHeader className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <CardTitle>预检规则方案包（Preflight Profiles）</CardTitle>
                <CardDescription>
                  自由组合多条官方/自定义脚本并覆写阈值参数，分别绑定至外封、前置页、目录或正文坑位。
                </CardDescription>
              </div>
              {isChief && (
                <Button size="sm" className="self-start sm:self-auto shrink-0" onClick={openCreateProfileDialog}>
                  <Plus className="h-4 w-4" /> 新建预检方案
                </Button>
              )}
            </CardHeader>
            <CardContent>
              <div className="grid grid-cols-1 sm:grid-cols-[repeat(auto-fill,minmax(22rem,1fr))] gap-4">
                {(profilesQuery.data ?? []).map((pf) => (
                  <div
                    key={pf.id}
                    className="rounded-xl border border-border p-4 space-y-3 bg-background/50 hover:border-primary/40 transition-colors"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="font-semibold text-base truncate">{pf.name}</div>
                        <div className="text-xs text-muted-foreground tabular-nums">
                          适用对象：{pf.target_type.toUpperCase()} · 包含 {pf.rules_binding.length}{" "}
                          条规则
                        </div>
                      </div>
                      {isChief && (
                        <div className="flex items-center gap-1 shrink-0">
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-8 px-2.5 text-xs"
                            onClick={() => openEditProfileDialog(pf)}
                          >
                            <Pencil className="h-3.5 w-3.5" /> 编辑
                          </Button>
                          <Button
                            size="icon"
                            variant="ghost"
                            className="h-8 w-8 text-destructive"
                            title="删除方案"
                            aria-label={`删除方案 ${pf.name}`}
                            onClick={() => {
                              if (window.confirm(`确定删除预检方案「${pf.name}」吗？`)) {
                                deleteProfileMutation.mutate(pf.id);
                              }
                            }}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </div>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {pf.rules_binding.map((b, idx) => {
                        const r = (rulesQuery.data ?? []).find((x) => x.id === b.rule_id);
                        const paramsObj =
                          b.params && typeof b.params === "object"
                            ? (b.params as Record<string, unknown>)
                            : {};
                        const paramEntries = Object.entries(paramsObj);
                        const paramSummary =
                          paramEntries.length > 0
                            ? ` · ${paramEntries.map(([k, v]) => `${k}=${String(v)}`).join(", ")}`
                            : "";
                        return (
                          <Badge
                            key={idx}
                            variant={b.severity === "WARNING" ? "warning" : "secondary"}
                            className="text-xs font-normal"
                          >
                            {r?.name ?? String(b.rule_id).slice(0, 8)} ({String(b.severity)}
                            {paramSummary})
                          </Badge>
                        );
                      })}
                      {pf.rules_binding.length === 0 && (
                        <span className="text-xs text-muted-foreground">未挂载任何规则</span>
                      )}
                    </div>
                  </div>
                ))}
                {(profilesQuery.data ?? []).length === 0 && (
                  <div className="col-span-full py-10 text-center text-sm text-muted-foreground">
                    尚未创建自定义方案（未绑定方案的坑位将自动运行全部适用的官方预置脚本）。
                  </div>
                )}
              </div>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {/* New Custom Rule Dialog */}
      <Dialog open={newRuleOpen} onOpenChange={setNewRuleOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>新建自定义沙箱规则</DialogTitle>
            <DialogDescription>创建后将在 Monaco 编辑器中打开，支持即时试跑与 AST 审计。</DialogDescription>
          </DialogHeader>
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              createRuleMutation.mutate();
            }}
          >
            <div>
              <Label>规则标识码 (Code) *</Label>
              <Input
                required
                placeholder="例如：custom_safe_margin_12mm"
                value={nrCode}
                onChange={(e) => setNrCode(e.target.value)}
              />
            </div>
            <div>
              <Label>规则显示名称 *</Label>
              <Input
                required
                placeholder="例如：正文安全边距 12mm 检查"
                value={nrName}
                onChange={(e) => setNrName(e.target.value)}
              />
            </div>
            <div>
              <Label>适用对象</Label>
              <select
                value={nrType}
                onChange={(e) => setNrType(e.target.value as "pdf" | "doc")}
                className="w-full h-9 rounded-md border border-input bg-card px-3 text-sm"
              >
                <option value="pdf">PDF 版面交付物</option>
                <option value="doc">上游文稿与原图</option>
              </select>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" onClick={() => setNewRuleOpen(false)}>
                取消
              </Button>
              <Button type="submit" disabled={createRuleMutation.isPending}>
                创建并编辑
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Create / Edit Profile Dialog */}
      <Dialog
        open={profileDialogOpen}
        onOpenChange={(open) => {
          setProfileDialogOpen(open);
          if (!open) setEditingProfileId(null);
        }}
      >
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{editingProfileId ? "编辑预检规则方案包" : "新建预检规则方案包"}</DialogTitle>
            <DialogDescription>
              勾选需要挂载的规则脚本，可单独调整阻断级别（ERROR / WARNING）并覆写 JSON 参数（如{" "}
              <code className="font-mono">{'{"min_dpi": 300}'}</code>）。
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              saveProfileMutation.mutate();
            }}
          >
            <div className="grid grid-cols-3 gap-3">
              <div className="col-span-2">
                <Label>方案名称 *</Label>
                <Input
                  required
                  placeholder="例如：标准内芯 A4 印刷方案 / 跨页外封专检"
                  value={pfName}
                  onChange={(e) => setPfName(e.target.value)}
                />
              </div>
              <div>
                <Label>对象类型</Label>
                <select
                  disabled={Boolean(editingProfileId)}
                  value={pfType}
                  onChange={(e) => {
                    setPfType(e.target.value as "pdf" | "doc");
                    setPfBindings([]);
                  }}
                  className="w-full h-9 rounded-md border border-input bg-card px-3 text-sm disabled:opacity-60"
                >
                  <option value="pdf">PDF 版面</option>
                  <option value="doc">上游文稿</option>
                </select>
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label className="mb-0">
                  挂载规则脚本（已选 {pfBindings.length} 条）
                </Label>
                <div className="flex items-center gap-2 text-sm">
                  <button
                    type="button"
                    onClick={() => {
                      const matched = (rulesQuery.data ?? []).filter(
                        (r) => r.target_type === pfType
                      );
                      setPfBindings((prev) => {
                        const map = new Map(prev.map((b) => [b.rule_id, b]));
                        return matched.map(
                          (r) =>
                            map.get(r.id) ?? {
                              rule_id: r.id,
                              severity:
                                r.default_severity === "WARNING" ? "WARNING" : "ERROR",
                              paramsText: "{}",
                            }
                        );
                      });
                    }}
                    className="text-primary hover:underline cursor-pointer"
                  >
                    全选当前类型
                  </button>
                  <span className="text-border">|</span>
                  <button
                    type="button"
                    onClick={() => setPfBindings([])}
                    className="text-muted-foreground hover:text-foreground cursor-pointer"
                  >
                    清空
                  </button>
                </div>
              </div>

              <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
                {(rulesQuery.data ?? [])
                  .filter((r) => r.target_type === pfType)
                  .map((r) => {
                    const binding = pfBindings.find((b) => b.rule_id === r.id);
                    let jsonInvalid = false;
                    if (binding && binding.paramsText.trim()) {
                      try {
                        const p = JSON.parse(binding.paramsText);
                        if (!p || typeof p !== "object" || Array.isArray(p)) jsonInvalid = true;
                      } catch {
                        jsonInvalid = true;
                      }
                    }
                    return (
                      <div
                        key={r.id}
                        className={cn(
                          "rounded-lg border p-2.5 space-y-2 transition-colors",
                          binding ? "border-primary/40 bg-accent/25" : "border-border"
                        )}
                      >
                        <label className="flex items-start justify-between gap-2 text-sm cursor-pointer">
                          <span className="flex items-start gap-2 min-w-0">
                            <input
                              type="checkbox"
                              className="mt-1"
                              checked={Boolean(binding)}
                              onChange={() => toggleRuleInProfile(r.id)}
                            />
                            <span className="min-w-0">
                              <span className="font-medium block">{r.name}</span>
                              {r.description && (
                                <span className="text-xs text-muted-foreground block line-clamp-1">
                                  {r.description}
                                </span>
                              )}
                            </span>
                          </span>
                          <span className="font-mono text-xs text-muted-foreground shrink-0">
                            {r.code}
                          </span>
                        </label>
                        {binding && (
                          <div className="space-y-1 pl-5">
                            <div className="grid grid-cols-3 gap-2">
                              <select
                                value={binding.severity}
                                onChange={(e) =>
                                  setPfBindings((prev) =>
                                    prev.map((x) =>
                                      x.rule_id === r.id
                                        ? {
                                            ...x,
                                            severity: e.target.value as "ERROR" | "WARNING",
                                          }
                                        : x
                                    )
                                  )
                                }
                                className="h-8 rounded border border-input bg-card px-2 text-xs"
                              >
                                <option value="ERROR">阻断 (ERROR)</option>
                                <option value="WARNING">警告 (WARNING)</option>
                              </select>
                              <Input
                                className={cn(
                                  "col-span-2 h-8 text-xs font-mono",
                                  jsonInvalid && "border-destructive focus-visible:ring-destructive"
                                )}
                                placeholder='覆写参数 JSON，例如 {"min_dpi": 300}'
                                value={binding.paramsText}
                                onChange={(e) =>
                                  setPfBindings((prev) =>
                                    prev.map((x) =>
                                      x.rule_id === r.id
                                        ? { ...x, paramsText: e.target.value }
                                        : x
                                    )
                                  )
                                }
                              />
                            </div>
                            {jsonInvalid && (
                              <div className="text-xs text-destructive">
                                参数必须为合法 JSON 对象（如 {"{}"} 或 {"{\"min_dpi\": 300}"}）
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => setProfileDialogOpen(false)}
              >
                取消
              </Button>
              <Button type="submit" disabled={saveProfileMutation.isPending}>
                <Save className="h-3.5 w-3.5" />
                {saveProfileMutation.isPending
                  ? "保存中..."
                  : editingProfileId
                    ? "保存修改"
                    : "创建方案"}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
