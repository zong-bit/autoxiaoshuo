import { useMemo, useState } from "react";
import { CheckCircle2, CircleAlert, CircleX, Loader2, PenLine } from "lucide-react";
import { api } from "../api.js";
import { mediaUrl } from "../lib/url.js";
import BlockingEditor from "./BlockingEditor.jsx";

function PositionConfirmCard({ job, awaiting, images, onDone }) {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);

  const positionImage = useMemo(() => {
    if (!awaiting) return null;
    const labelBase = awaiting.sceneName ? `位置关系·${awaiting.sceneName}` : "位置关系·开场";
    const labelMatches = images
      .filter(
        (item) =>
          item.kind === "position" &&
          String(item.label || "").replace(/（校验未过）$/, "").trim() === labelBase,
      )
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    if (labelMatches.length) return labelMatches[0];
    return images.find((item) => item.id === awaiting.imageId) || null;
  }, [awaiting, images]);

  if (!awaiting) return null;

  const act = async (action) => {
    if (busy) return;
    setBusy(action);
    setError("");
    try {
      await api.confirmPosition(job.id, action, {
        imageId: awaiting.imageId || null,
        sceneName: awaiting.sceneName || "",
      });
      onDone?.();
    } catch (actError) {
      setError(actError.message);
    } finally {
      setBusy("");
    }
  };

  const refreshImages = () =>
    api
      .listImages()
      .then((list) => onDone?.(list))
      .catch(() => {});

  return (
    <>
      <div className="image-preview-card position-confirm-card">
        <div className="image-preview-head">
          <strong>位置图待人工确认——{awaiting.sceneName || "开场"}</strong>
        </div>
        <div className="position-confirm-body">
          {positionImage ? (
            <img src={mediaUrl(positionImage.url)} alt={positionImage.label || "位置关系图"} />
          ) : (
            <div className="empty-state small">
              位置图已被删除。可删除任务重跑，或直接选择「跳过位置图」继续生成。
            </div>
          )}
          <div className="position-confirm-side">
            <p className="position-confirm-meta">
              场景：{awaiting.sceneName || "开场"} · 合成 {awaiting.attempts} 次
            </p>
            <p
              className={`position-confirm-status ${awaiting.passed && !awaiting.unverified ? "is-ok" : "is-bad"}`}
            >
              {awaiting.passed && !awaiting.unverified ? (
                <>
                  <CheckCircle2 size={14} /> 自动校验通过（仅供参考，以你的判断为准）
                </>
              ) : awaiting.passed && awaiting.unverified ? (
                <>
                  <CircleAlert size={14} /> 未经自动校验——校验服务不可用，请人工仔细核对人数/站位/朝向
                </>
              ) : (
                <>
                  <CircleX size={14} /> 自动校验未通过
                </>
              )}
            </p>
            {awaiting.issues && <p className="position-confirm-issues">{awaiting.issues}</p>}
            {positionImage?.blockingAnnotatedImageId &&
              images.find((item) => item.id === positionImage.blockingAnnotatedImageId) && (
                <details className="position-confirm-annotated">
                  <summary>对照：预期站位标注图</summary>
                  <img
                    src={mediaUrl(images.find((item) => item.id === positionImage.blockingAnnotatedImageId).url)}
                    alt="站位标注底图"
                  />
                </details>
              )}
            <div className="position-confirm-actions">
              <button
                className="primary-button"
                disabled={Boolean(busy) || !positionImage}
                onClick={() => act("confirm")}
              >
                {busy === "confirm" ? <Loader2 size={15} className="spin" /> : <CheckCircle2 size={15} />}
                确认使用，继续生成
              </button>
              <button
                className="secondary-button"
                disabled={Boolean(busy) || !positionImage?.blockingLayout}
                title={positionImage?.blockingLayout ? "拖拽调整人物位置/朝向/姿势后重新合成，再回来确认" : "该图无布局数据，无法编辑"}
                onClick={() => setEditing(true)}
              >
                <PenLine size={15} />
                编辑布局重新合成
              </button>
              <button
                className="secondary-button"
                disabled={Boolean(busy)}
                onClick={() => act("skip")}
              >
                跳过位置图，直接生成
              </button>
            </div>
            <p className="section-note">
              该场景链在等你的确认（不占用 GPU），其他场景继续处理不受阻塞。编辑布局会拖拽调人物位置/朝向后自动重新合成，合成完回到这里再点「确认使用」。
            </p>
            {error && <p className="position-confirm-error">{error}</p>}
          </div>
        </div>
      </div>
      {editing && positionImage && (
        <BlockingEditor
          image={positionImage}
          images={images}
          onClose={() => setEditing(false)}
          onRefresh={refreshImages}
        />
      )}
    </>
  );
}

export default function PositionConfirmModal({ job, images, onDone }) {
  const awaitingList = useMemo(() => {
    const list = Array.isArray(job?.awaitingPositionConfirms) ? job.awaitingPositionConfirms : [];
    if (list.length) return list;
    return job?.awaitingPositionConfirm ? [job.awaitingPositionConfirm] : [];
  }, [job]);

  if (!awaitingList.length) return null;

  return (
    <div className="image-preview-modal position-confirm-modal">
      <div className={`position-confirm-row${awaitingList.length > 1 ? " is-multi" : ""}`}>
        {awaitingList.map((awaiting) => (
          <PositionConfirmCard
            key={awaiting.gateId || awaiting.imageId || awaiting.sceneName || "opening"}
            job={job}
            awaiting={awaiting}
            images={images}
            onDone={onDone}
          />
        ))}
      </div>
    </div>
  );
}
