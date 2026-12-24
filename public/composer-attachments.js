const MAX_ATTACHMENT_BYTES = 25 * 1_048_576;
const MAX_MESSAGE_ATTACHMENTS = 100;
const t = (key, params) => globalThis.lantingI18n ? globalThis.lantingI18n.t(key, params) : key;

/**
 * Full lifecycle of composer attachment drafts: selection, queuing, upload, retry, and removal.
 * The main application still owns group state; each operation reads a fresh context here.
 */
export function createComposerAttachmentsController({
  input,
  list,
  composer,
  messageInput,
  request,
  context,
  onWarning,
  onChange,
  errorMessage,
}) {
  let pending = [];
  const uploads = new Map();

  input.addEventListener("change", () => {
    const files = [...input.files];
    input.value = "";
    void uploadFiles(files);
  });

  if (composer && messageInput) {
    function clearAttachmentDrag() {
      composer.classList.remove("file-drag-over");
      composer.removeAttribute("data-drop-label");
    }

    function isFileDrag(event) {
      return Array.from(event.dataTransfer?.types ?? []).includes("Files");
    }

    for (const name of ["dragenter", "dragover"]) {
      composer.addEventListener(name, (event) => {
        if (!isFileDrag(event) || !canReceiveFiles()) {
          clearAttachmentDrag();
          return;
        }
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        composer.classList.add("file-drag-over");
        composer.setAttribute("data-drop-label", t("attach.dropHere"));
      });
    }
    composer.addEventListener("dragleave", (event) => {
      if (!composer.contains(event.relatedTarget)) clearAttachmentDrag();
    });
    composer.addEventListener("drop", (event) => {
      event.preventDefault();
      clearAttachmentDrag();
      if (!canReceiveFiles()) return;
      const transfer = event.dataTransfer;
      const files = [];
      let folders = false;
      let unsupported = false;
      // Entry access is synchronous: browsers protect the drag data after this event.
      if (transfer?.items?.length) {
        for (const item of transfer.items) {
          if (item.kind !== "file") {
            unsupported = true;
            continue;
          }
          if (item.webkitGetAsEntry?.()?.isDirectory) {
            folders = true;
            continue;
          }
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      } else {
        files.push(...(transfer?.files ?? []));
        unsupported = files.length === 0;
      }
      const notices = [];
      if (folders) notices.push(t("attach.noFolders"));
      if (unsupported && files.length === 0 && !folders) notices.push(t("attach.noWebContent"));
      void uploadFiles(files, notices);
    });

    // A drop anywhere else must never navigate away from the conversation.
    document.addEventListener("dragover", (event) => {
      event.preventDefault();
      if (!canReceiveFiles()) clearAttachmentDrag();
    });
    document.addEventListener("drop", (event) => {
      event.preventDefault();
      clearAttachmentDrag();
    });
    document.addEventListener("dragend", clearAttachmentDrag);
    document.addEventListener("dragleave", (event) => {
      if (!event.relatedTarget) clearAttachmentDrag();
    });
    window.addEventListener("blur", clearAttachmentDrag);

    messageInput.addEventListener("paste", (event) => {
      const files = Array.from(event.clipboardData?.files ?? []);
      if (!files.length || !canReceiveFiles()) return;
      event.preventDefault();
      const now = new Date();
      const pad = (value) => String(value).padStart(2, "0");
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      void uploadFiles(files.map((file, index) => {
        if (!/^image\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(file.name) || !file.type.startsWith("image/")) return file;
        const extension = file.name.split(".").pop().toLowerCase();
        const suffix = files.length > 1 ? `-${index + 1}` : "";
        return new File([file], `screenshot-${stamp}${suffix}.${extension}`, { type: file.type, lastModified: file.lastModified });
      }));
    });

  }

  function canReceiveFiles() {
    const current = context();
    return Boolean(current.groupId);
  }

  function canChoose() {
    return canReceiveFiles() && pending.length < MAX_MESSAGE_ATTACHMENTS;
  }

  async function uploadFiles(files, notices = []) {
    if (!canReceiveFiles()) return;
    const available = Math.max(0, MAX_MESSAGE_ATTACHMENTS - pending.length);
    if (files.length > available) {
      notices.push(t("attach.tooMany", { max: MAX_MESSAGE_ATTACHMENTS, count: available }));
    }
    if (notices.length) onWarning(notices.join(" "));
    await Promise.all(files.slice(0, available).map((file) => uploadFile(file)));
  }

  async function uploadFile(file) {
    const current = context();
    const draft = {
      clientId: crypto.randomUUID(),
      originalName: file.name || t("attach.untitledFile"),
      size: file.size,
      status: "preparing",
      statusText: t("attach.preparing"),
      // Queuing and retries both need to upload it again, so retain the file on the draft.
      file,
      groupId: current.groupId,
    };
    pending.push(draft);
    render();
    onChange();
    if (file.size > MAX_ATTACHMENT_BYTES) {
      // Only choosing a different file can help; retrying cannot. Drop file so the list omits the retry button.
      Object.assign(draft, { status: "failed", statusText: t("attach.tooLarge"), file: null });
      render();
      onChange();
      return;
    }
    await startUpload(draft);
  }

  /**
   * The complete upload flow for one draft is reentrant: disconnection queues it, then flushQueued()
   * calls it again after reconnection; Retry can also call it again after failure.
   */
  async function startUpload(draft) {
    if (!draft.file) return;
    let current = context();
    if (!current.authenticated) {
      Object.assign(draft, { status: "queued", statusText: t("attach.waitingReconnect") });
      render();
      onChange();
      return;
    }
    // The group may change while queued. Attachments belong to a group and must not move to the new one.
    if (!matchesContext(draft, current)) {
      Object.assign(draft, {
        status: "failed",
        statusText: t("attach.groupChanged"),
        file: null,
      });
      render();
      onChange();
      return;
    }

    const { clientId, file } = draft;
    const controller = new AbortController();
    uploads.set(clientId, controller);
    Object.assign(draft, { status: "preparing", statusText: t("attach.preparing") });
    render();
    onChange();
    try {
      const ticket = await request("attachment.ticket", {
        groupId: draft.groupId,
        originalName: file.name || t("attach.untitledFile"),
        declaredMime: file.type || "application/octet-stream",
        expectedSize: file.size,
      });
      current = context();
      if (!matchesContext(draft, current)) {
        throw new Error(t("attach.changedDuringUpload"));
      }
      Object.assign(draft, { status: "uploading", statusText: t("attach.uploading") });
      render();
      const response = await fetch("/attachments/upload", {
        method: "POST",
        headers: { "x-upload-ticket": ticket.ticket, "content-type": "application/octet-stream" },
        body: file,
        cache: "no-store",
        signal: controller.signal,
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        const error = new Error(body?.error?.message || t("attach.uploadFailed"));
        error.code = body?.error?.code;
        error.text = body?.error?.text;
        throw error;
      }
      if (!body?.attachment?.id) throw new Error(t("attach.noId"));
      Object.assign(draft, body.attachment, {
        clientId,
        status: "ready",
        statusText: t("attach.complete"),
        file: null,
      });
    } catch (error) {
      // A disconnection is not a terminal failure; return to the queue until the next connection.
      if (!context().authenticated && error?.name !== "AbortError") {
        Object.assign(draft, { status: "queued", statusText: t("attach.waitingReconnect") });
      } else {
        Object.assign(draft, {
          status: "failed",
          statusText: error?.name === "AbortError" ? t("attach.cancelled") : errorMessage(error),
        });
      }
    } finally {
      uploads.delete(clientId);
      render();
      onChange();
    }
  }

  /** Finish uploading queued attachments after reconnection and authentication succeed. */
  async function flushQueued() {
    const queued = pending.filter((draft) => draft.status === "queued");
    if (queued.length === 0) return;
    await Promise.all(queued.map((draft) => startUpload(draft)));
  }

  function render() {
    list.replaceChildren();
    list.hidden = pending.length === 0;
    for (const attachment of pending) {
      const item = document.createElement("div");
      item.className = "attachment-item";
      item.dataset.status = attachment.status;
      const name = document.createElement("span");
      name.className = "attachment-name";
      name.textContent = attachment.originalName || t("attach.untitledFile");
      const meta = document.createElement("small");
      meta.className = "attachment-meta";
      meta.textContent = attachment.status === "ready"
        ? t("attach.ready", { size: formatFileSize(attachment.size) })
        : attachment.statusText || t("attach.processing");
      const actions = document.createElement("div");
      actions.className = "attachment-actions";
      // If upload failed but the file remains available, allow another attempt; Remove can discard it instead.
      if (attachment.status === "failed" && attachment.file) {
        const retry = document.createElement("button");
        retry.className = "quiet attachment-retry";
        retry.type = "button";
        retry.textContent = t("common.retry");
        retry.setAttribute("aria-label", t("attach.retry", { name: attachment.originalName || t("attach.untitledFile") }));
        retry.addEventListener("click", () => void startUpload(attachment));
        actions.append(retry);
      }
      const remove = document.createElement("button");
      remove.className = "quiet attachment-remove";
      remove.type = "button";
      remove.textContent = t("attach.removeButton");
      remove.setAttribute("aria-label", t("attach.remove", { name: attachment.originalName || t("attach.untitledFile") }));
      remove.addEventListener("click", () => removeAttachment(attachment));
      actions.append(remove);
      item.append(name, meta, actions);
      list.append(item);
    }
  }

  function removeAttachment(attachment) {
    uploads.get(attachment.clientId)?.abort();
    uploads.delete(attachment.clientId);
    replace(pending.filter((candidate) => candidate !== attachment));
  }

  function replace(attachments) {
    pending = attachments;
    render();
    onChange();
  }

  return {
    get active() {
      return pending.length > 0;
    },
    canChoose,
    choose: () => input.click(),
    flushQueued,
    hasUnfinished: () => uploads.size > 0 || pending.some((draft) => draft.status === "queued"),
    ready: () => pending.filter((attachment) =>
      attachment.status === "ready" && typeof attachment.id === "string"
    ),
    consumeReady() {
      replace(pending.filter((attachment) => attachment.status !== "ready"));
    },
    restore(attachments) {
      replace(mergeAttachments(attachments, pending));
    },
    replace,
    relabel: render,
    clear() {
      for (const controller of uploads.values()) controller.abort();
      uploads.clear();
      pending = [];
      render();
    },
  };
}

function matchesContext(draft, context) {
  return draft.groupId === context.groupId;
}

function mergeAttachments(first, second) {
  const merged = [];
  const seen = new Set();
  for (const attachment of [...first, ...second]) {
    const key = attachment.id || attachment.clientId;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(attachment);
  }
  return merged;
}

function formatFileSize(value) {
  if (!Number.isFinite(value)) return t("attach.file");
  if (value < 1_024) return `${value} B`;
  if (value < 1_048_576) return `${Math.ceil(value / 1_024)} KiB`;
  return `${(value / 1_048_576).toFixed(1)} MiB`;
}
