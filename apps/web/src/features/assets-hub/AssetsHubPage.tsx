import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, FileBox, FolderArchive, Plus, Sparkles, Trash2, Type } from "lucide-react";
import { toast } from "sonner";
import { apiClient, extractErrorMessage, uploadToPresignedUrl } from "@/lib/api";
import { ASSET_CATEGORY_LABELS, formatBytes, formatDateTime, openSafeUrl } from "@/lib/utils";
import { useActiveRoles, useAppStore } from "@/stores/appStore";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input, Label, Textarea } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

type AssetCat = "indesign_template" | "font_pack" | "graphic_element";

export function AssetsHubPage() {
  const queryClient = useQueryClient();
  const { user, activePublicationId } = useAppStore();
  const roles = useActiveRoles();
  const isChief = roles.has("chief_editor");

  const [categoryFilter, setCategoryFilter] = useState<string>("");
  const [uploadOpen, setUploadOpen] = useState(false);
  const [category, setCategory] = useState<AssetCat>("indesign_template");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [versionTag, setVersionTag] = useState("v1.0");
  const [isGlobal, setIsGlobal] = useState(false);
  const [file, setFile] = useState<File | null>(null);

  const assetsQuery = useQuery({
    queryKey: ["assets", activePublicationId, categoryFilter],
    enabled: Boolean(activePublicationId),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/assets", {
        params: { query: categoryFilter ? { category: categoryFilter } : {} },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const uploadMutation = useMutation({
    mutationFn: async () => {
      if (!file) throw new Error("请先选择要上传的文件");
      const contentType = file.type || "application/octet-stream";
      const initResp = await apiClient.POST("/api/v1/assets/upload-init", {
        body: {
          category,
          filename: file.name,
          version_tag: versionTag.trim() || "v1.0",
          content_type: contentType,
          is_global: isGlobal,
        },
      });
      if (initResp.error || !initResp.data) {
        throw new Error(extractErrorMessage(initResp.error, "获取直传签名失败"));
      }
      await uploadToPresignedUrl(initResp.data.upload_url, file, contentType);

      const createResp = await apiClient.POST("/api/v1/assets", {
        body: {
          asset_id: initResp.data.asset_id,
          category,
          name: name.trim() || file.name,
          description: description.trim() || null,
          file_key: initResp.data.file_key,
          file_size: file.size,
          version_tag: versionTag.trim() || "v1.0",
          is_global: isGlobal,
        },
      });
      if (createResp.error || !createResp.data) {
        throw new Error(extractErrorMessage(createResp.error, "登记资产元数据失败"));
      }
      return createResp.data;
    },
    onSuccess: () => {
      toast.success("视觉资产已直传归档至永久存储桶");
      setUploadOpen(false);
      setCategory("indesign_template");
      setName("");
      setDescription("");
      setVersionTag("v1.0");
      setIsGlobal(false);
      setFile(null);
      queryClient.invalidateQueries({ queryKey: ["assets"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const deleteMutation = useMutation({
    mutationFn: async (assetId: string) => {
      const { error } = await apiClient.DELETE("/api/v1/assets/{asset_id}", {
        params: { path: { asset_id: assetId } },
      });
      if (error) throw new Error(extractErrorMessage(error));
    },
    onSuccess: () => {
      toast.success("资产已删除");
      queryClient.invalidateQueries({ queryKey: ["assets"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const handleDownload = async (assetId: string) => {
    const { data, error } = await apiClient.GET("/api/v1/assets/{asset_id}/download", {
      params: { path: { asset_id: assetId } },
    });
    if (error || !data) {
      toast.error(extractErrorMessage(error, "获取下载链接失败"));
      return;
    }
    if (!openSafeUrl(data.download_url)) {
      toast.error("下载链接无效，请稍后重试");
    }
  };

  const categoryIcon = (cat: string) => {
    if (cat === "font_pack") return <Type className="h-4 w-4 text-primary" />;
    if (cat === "graphic_element") return <Sparkles className="h-4 w-4 text-amber-600" />;
    return <FileBox className="h-4 w-4 text-primary" />;
  };

  return (
    <div className="p-4 sm:p-6 w-full space-y-5 sm:space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-editorial text-2xl font-bold">公共视觉资产与母版库</h1>
          <p className="text-sm text-muted-foreground mt-1">
            集中托管标准 InDesign 母版（.indt / .idml）、跨页封面母版、授权正文字体包与通用矢量装饰元素，永久归档于{" "}
            <code className="font-mono">sophora-archive</code>。
          </p>
        </div>
        {isChief && (
          <Button onClick={() => setUploadOpen(true)}>
            <Plus className="h-4 w-4" /> 上传新母版 / 资产
          </Button>
        )}
      </div>

      {/* Category Pills */}
      <div className="flex flex-wrap gap-2">
        {[
          { key: "", label: "全部资产" },
          { key: "indesign_template", label: "InDesign 母版" },
          { key: "font_pack", label: "授权字体包" },
          { key: "graphic_element", label: "视觉装饰元素" },
        ].map((tab) => (
          <Button
            key={tab.key}
            size="sm"
            variant={categoryFilter === tab.key ? "default" : "outline"}
            onClick={() => setCategoryFilter(tab.key)}
          >
            {tab.label}
          </Button>
        ))}
      </div>

      {/* Responsive Auto-Fill Grid per spec */}
      <div className="grid grid-cols-1 sm:grid-cols-[repeat(auto-fill,minmax(18rem,1fr))] gap-4">
        {(assetsQuery.data ?? []).map((asset) => (
          <Card key={asset.id} className="flex flex-col justify-between">
            <CardHeader className="pb-3">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <div className="h-8 w-8 rounded-lg bg-accent flex items-center justify-center shrink-0">
                    {categoryIcon(asset.category)}
                  </div>
                  <div className="min-w-0">
                    <CardTitle className="text-base truncate">{asset.name}</CardTitle>
                    <CardDescription className="text-xs">
                      {ASSET_CATEGORY_LABELS[asset.category] ?? asset.category} · {asset.version_tag}
                    </CardDescription>
                  </div>
                </div>
                <Badge variant={asset.publication_id ? "secondary" : "default"} className="shrink-0">
                  {asset.publication_id ? "本刊" : "全站通用"}
                </Badge>
              </div>
            </CardHeader>
            <CardContent className="space-y-4">
              <p className="text-sm text-muted-foreground line-clamp-2 min-h-[2.5rem]">
                {asset.description || "暂无使用说明"}
              </p>
              <div className="text-xs tabular-nums text-muted-foreground flex items-center justify-between border-t border-border pt-3">
                <span className="font-mono">{formatBytes(asset.file_size)}</span>
                <span>
                  {asset.uploader_name || "编辑部"} · {formatDateTime(asset.updated_at)}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <Button size="sm" className="flex-1" onClick={() => handleDownload(asset.id)}>
                  <Download className="h-3.5 w-3.5" /> 下载文件
                </Button>
                {isChief && (asset.publication_id || user?.is_super_admin) && (
                  <Button
                    size="icon"
                    variant="outline"
                    className="h-8 w-8 text-destructive"
                    title="删除资产"
                    aria-label={`删除资产 ${asset.name}`}
                    onClick={() => {
                      if (window.confirm(`确定删除视觉资产「${asset.name}」吗？此操作不可撤销。`)) {
                        deleteMutation.mutate(asset.id);
                      }
                    }}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>
        ))}
        {assetsQuery.isError && (
          <div className="col-span-full rounded-xl border border-destructive/40 bg-destructive/5 py-10 text-center space-y-2">
            <div className="text-sm font-medium text-destructive">
              加载视觉资产列表失败：{extractErrorMessage(assetsQuery.error)}
            </div>
            <Button size="sm" variant="outline" onClick={() => assetsQuery.refetch()}>
              重新加载
            </Button>
          </div>
        )}
        {(assetsQuery.data ?? []).length === 0 && !assetsQuery.isLoading && !assetsQuery.isError && (
          <div className="col-span-full rounded-xl border border-dashed border-border py-14 text-center space-y-2">
            <FolderArchive className="h-8 w-8 mx-auto text-muted-foreground/60" />
            <div className="text-base font-medium">暂无视觉母版资产</div>
            <p className="text-sm text-muted-foreground">
              主编可上传官方 .idml/.indt 母版与授权字体包，供美编统一下载使用。
            </p>
            {isChief && (
              <div className="pt-2">
                <Button size="sm" onClick={() => setUploadOpen(true)}>
                  <Plus className="h-4 w-4" /> 上传首个母版 / 字体包
                </Button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Upload Dialog */}
      <Dialog
        open={uploadOpen}
        onOpenChange={(open) => {
          setUploadOpen(open);
          if (!open) {
            setName("");
            setDescription("");
            setVersionTag("v1.0");
            setIsGlobal(false);
            setFile(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>上传公共视觉资产</DialogTitle>
            <DialogDescription>
              通过 HTTPS Presigned URL 直传至 MinIO 永久归档桶，支持大体积母版与字体压缩包。
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              uploadMutation.mutate();
            }}
          >
            <div>
              <Label>资产分类 *</Label>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value as AssetCat)}
                className="w-full h-9 rounded-md border border-input bg-card px-3 text-sm"
              >
                <option value="indesign_template">InDesign 母版 (.indt / .idml)</option>
                <option value="font_pack">授权字体包 (.zip / .otf / .ttf)</option>
                <option value="graphic_element">视觉装饰元素 (.ai / .svg / .eps)</option>
              </select>
            </div>
            <div>
              <Label>选择文件 *</Label>
              <Input
                type="file"
                required
                onChange={(e) => {
                  const f = e.target.files?.[0] ?? null;
                  setFile(f);
                  if (f && !name) setName(f.name);
                }}
              />
            </div>
            <div className="grid grid-cols-3 gap-3">
              <div className="col-span-2">
                <Label>显示名称 *</Label>
                <Input required value={name} onChange={(e) => setName(e.target.value)} />
              </div>
              <div>
                <Label>版本号</Label>
                <Input value={versionTag} onChange={(e) => setVersionTag(e.target.value)} />
              </div>
            </div>
            <div>
              <Label>适用栏目与说明</Label>
              <Textarea
                rows={3}
                placeholder="说明适用开本、3mm出血设置、段落样式或字体授权范围..."
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>
            {user?.is_super_admin && (
              <label className="flex items-center gap-2 text-sm cursor-pointer">
                <input
                  type="checkbox"
                  checked={isGlobal}
                  onChange={(e) => setIsGlobal(e.target.checked)}
                />
                设为全站通用母版/字体包（所有刊物工作空间可见）
              </label>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" onClick={() => setUploadOpen(false)}>
                取消
              </Button>
              <Button type="submit" disabled={uploadMutation.isPending}>
                {uploadMutation.isPending ? "正在直传 MinIO..." : "确认上传"}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
