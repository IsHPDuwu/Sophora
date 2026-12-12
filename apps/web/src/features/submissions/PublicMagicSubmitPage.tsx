import { useState } from "react";
import { useParams } from "react-router-dom";
import { useMutation, useQuery } from "@tanstack/react-query";
import { CheckCircle2, FileUp } from "lucide-react";
import { toast } from "sonner";
import { apiClient, apiUploadForm, extractErrorMessage, type Schemas } from "@/lib/api";
import { formatDateTime } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input, Label, Textarea } from "@/components/ui/input";

export function PublicMagicSubmitPage() {
  const { token } = useParams<{ token: string }>();
  const [title, setTitle] = useState("");
  const [subtitle, setSubtitle] = useState("");
  const [authorName, setAuthorName] = useState("");
  const [authorContact, setAuthorContact] = useState("");
  const [markdown, setMarkdown] = useState("");
  const [notes, setNotes] = useState("");
  const [docFile, setDocFile] = useState<File | null>(null);
  const [images, setImages] = useState<File[]>([]);
  const [submittedResult, setSubmittedResult] = useState<Schemas["SubmissionResponse"] | null>(null);

  const inviteQuery = useQuery({
    queryKey: ["public-invite", token],
    enabled: Boolean(token),
    retry: false,
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/public/invites/{token}", {
        params: { path: { token: token! } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error, "约稿链接无效或已过期"));
      if (data.existing_title && !title) setTitle(data.existing_title);
      if (data.existing_author_name && !authorName) setAuthorName(data.existing_author_name);
      return data;
    },
  });

  const submitMutation = useMutation({
    mutationFn: async () => {
      const fd = new FormData();
      fd.append("title", title.trim());
      fd.append("author_name", authorName.trim());
      if (subtitle.trim()) fd.append("subtitle", subtitle.trim());
      if (authorContact.trim()) fd.append("author_contact", authorContact.trim());
      if (markdown.trim()) fd.append("clean_markdown", markdown.trim());
      if (notes.trim()) fd.append("editor_notes", notes.trim());
      if (docFile) fd.append("manuscript_file", docFile);
      images.forEach((img) => fd.append("images", img));
      return apiUploadForm<Schemas["SubmissionResponse"]>(
        `/api/v1/public/invites/${token}/submit`,
        fd,
        false
      );
    },
    onSuccess: (res) => {
      setSubmittedResult(res);
      toast.success("投稿提交成功！编辑部将尽快开展审校。");
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  return (
    <div className="min-h-screen bg-background py-10 px-4">
      <div className="max-w-2xl mx-auto space-y-6">
        <div className="text-center space-y-2">
          <div className="mx-auto h-11 w-11 rounded-xl bg-primary text-primary-foreground flex items-center justify-center font-editorial text-xl font-bold">
            槐
          </div>
          <h1 className="font-editorial text-2xl font-bold">槐序 · 外部作者免登投稿通道</h1>
          <p className="text-xs text-muted-foreground">
            无需注册账号，直接提交文稿（.docx / .md）与原始高清配图；若后续收到退修意见，可使用本链接直接上传修订版。
          </p>
        </div>

        {inviteQuery.isError ? (
          <Card>
            <CardContent className="py-12 text-center space-y-2">
              <div className="text-base font-semibold text-destructive">约稿链接不可用</div>
              <p className="text-xs text-muted-foreground">
                {extractErrorMessage(inviteQuery.error)}
              </p>
            </CardContent>
          </Card>
        ) : submittedResult ? (
          <Card>
            <CardContent className="py-12 text-center space-y-3">
              <CheckCircle2 className="h-12 w-12 mx-auto text-emerald-600" />
              <h2 className="font-editorial text-xl font-bold">提交成功！</h2>
              <p className="text-sm text-muted-foreground">
                稿件《{submittedResult.title}》已记录为{" "}
                <strong className="font-mono">v{submittedResult.latest_version_num}</strong>（共{" "}
                {submittedResult.latest_word_count} 字），后台正在自动完成字数与配图清晰度体检。
              </p>
              <Button variant="outline" onClick={() => setSubmittedResult(null)}>
                再次提交新修订版
              </Button>
            </CardContent>
          </Card>
        ) : inviteQuery.data ? (
          <Card>
            <CardHeader>
              <div className="flex items-center justify-between flex-wrap gap-2">
                <div>
                  <CardTitle className="font-editorial text-lg">
                    {inviteQuery.data.publication_name}
                    {inviteQuery.data.target_section ? ` · ${inviteQuery.data.target_section}` : ""}
                  </CardTitle>
                  <CardDescription>
                    {inviteQuery.data.invitee_name
                      ? `致 ${inviteQuery.data.invitee_name} · `
                      : ""}
                    剩余可用次数 {inviteQuery.data.remaining_uses} · 有效期至{" "}
                    {formatDateTime(inviteQuery.data.expires_at)}
                  </CardDescription>
                </div>
                {inviteQuery.data.existing_submission_id && (
                  <Badge variant="warning">修订模式：将作为新版本续传</Badge>
                )}
              </div>
            </CardHeader>
            <CardContent>
              <form
                className="space-y-4"
                onSubmit={(e) => {
                  e.preventDefault();
                  submitMutation.mutate();
                }}
              >
                <div>
                  <Label>文章标题 *</Label>
                  <Input required value={title} onChange={(e) => setTitle(e.target.value)} />
                </div>
                <div className="grid sm:grid-cols-2 gap-3">
                  <div>
                    <Label>作者署名 *</Label>
                    <Input
                      required
                      value={authorName}
                      onChange={(e) => setAuthorName(e.target.value)}
                    />
                  </div>
                  <div>
                    <Label>联系方式（邮箱 / 微信）</Label>
                    <Input
                      value={authorContact}
                      onChange={(e) => setAuthorContact(e.target.value)}
                    />
                  </div>
                </div>
                <div>
                  <Label>副标题（可选）</Label>
                  <Input value={subtitle} onChange={(e) => setSubtitle(e.target.value)} />
                </div>
                <div>
                  <Label>上传文稿文件（.docx 或 .md）</Label>
                  <Input
                    type="file"
                    accept=".docx,.md,.txt"
                    onChange={(e) => setDocFile(e.target.files?.[0] ?? null)}
                  />
                </div>
                <div>
                  <Label>上传原始高清配图（请勿上传微信压缩图，建议长边 ≥ 1200px）</Label>
                  <Input
                    type="file"
                    multiple
                    accept="image/*"
                    onChange={(e) => setImages(Array.from(e.target.files ?? []))}
                  />
                </div>
                <div>
                  <Label>在线正文（若未上传 .docx/.md 可直接粘贴）</Label>
                  <Textarea
                    rows={6}
                    value={markdown}
                    onChange={(e) => setMarkdown(e.target.value)}
                  />
                </div>
                <div>
                  <Label>给编辑的备注 / 修改说明</Label>
                  <Input value={notes} onChange={(e) => setNotes(e.target.value)} />
                </div>
                <Button type="submit" className="w-full h-10" disabled={submitMutation.isPending}>
                  <FileUp className="h-4 w-4" />{" "}
                  {submitMutation.isPending ? "正在上传并体检..." : "提交文稿与原图"}
                </Button>
              </form>
            </CardContent>
          </Card>
        ) : (
          <div className="text-center text-sm text-muted-foreground py-12">正在验证约稿链接...</div>
        )}
      </div>
    </div>
  );
}
