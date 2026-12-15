// Sidebar "Session" view: Session header, breadcrumb, status dropdown, recap/next,
// and collapsible References section.

import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { run } from "herdr";
import {
  effectiveSessionStatus,
  buildReferenceItems,
  formatRelativeAge,
  sessionActivityTimestamp,
  formatActivityTooltip,
  resolveSessionSpaceStatus,
} from "./state.js";
import { coordinator, folder } from "./runtime.js";
import {
  icon,
  statusBadge,
  statusDropdownBadge,
  foreignHostChip,
  renderPinnedErrorBanner,
} from "./ui.js";
import {
  isMenuOpen,
  openMoveMenu,
  startRename,
  renderInlineRename,
  renderMenuPopover,
  renderMovePopover,
} from "./popovers.js";

export function renderSessionView({
  view,
  t,
  header,
  snap,
  activeSpace,
  activeBanner,
  isRefreshing,
  resolvedView,
  buildStatusMenuItems,
  buildSessionHeaderMenuItems,
  resumeSingleSession,
  renderReferencesSection,
}) {
  const session = resolvedView.session ?? null;
  const parentStream = resolvedView.stream ?? null;

  if (!session) {
    return renderPinnedErrorBanner(
      v_flex()
        .size_full()
        .bg(t.chrome)
        .text_size(12)
        .text_color(t.foreground)
        .child(header),
      activeBanner,
      t
    ).child(div().p(12).text_color(t.dim).child("Loading Session…"));
  }

  const tabPane = resolvedView.terminal
    ? snap.panes.find((p) => p.terminal === resolvedView.terminal) ?? null
    : null;
  const termInfo = resolvedView.terminal
    ? snap.terminalList.find((item) => (item.address ?? item.id) === resolvedView.terminal) ?? null
    : null;
  const liveAgent = resolvedView.terminal
    ? snap.agents.find((a) => a.address === resolvedView.terminal) ?? null
    : null;
  const sessionActivity = resolvedView.isUnopened
    ? sessionActivityTimestamp(session)
    : sessionActivityTimestamp(session, liveAgent);
  const liveAgeLabel = sessionActivity.isLive ? formatRelativeAge(sessionActivity.ms) : "";
  const effectiveStatus = resolvedView.isUnopened
    ? session.status
    : effectiveSessionStatus(session, {
        pane: tabPane,
        terminal: termInfo,
        agent: liveAgent,
      });
  const sessionIcon = resolvedView.isUnopened
    ? div().flex_none().text_size(11).text_color(t.dim).child("○")
    : icon(tabPane?.program, 13, t.muted);
  const isLocalDocumentSession = coordinator.machineForHost(session.host_id) === null;
  const references = buildReferenceItems(session, {
    externalDocuments:
      coordinator.herdrConfig.viewer_mode === "system" && isLocalDocumentSession,
  });
  const streamKey = parentStream?.key ?? session.stream;
  const streamLabel = parentStream?.title || coordinator.streamTitle(streamKey);
  const sessionForeignHost = coordinator.foreignHostBadge(session, activeSpace?.machine);
  const sessionWritable = !(sessionForeignHost && sessionForeignHost.state !== "online");
  const isSessionMoving = coordinator.isPending(`move:${session.key}`);
  const isSessionMoveOpen =
    view.interaction?.kind === "move" && view.interaction.sessionKey === session.key;
  const spaceStatus = !resolvedView.isUnopened
    ? resolveSessionSpaceStatus({
        sessionKey: session.key,
        streamKey,
        sessionDirectory: session.directory ?? null,
        spaces: snap.allSpaces ?? [],
        panes: snap.panes ?? [],
        terminalList: snap.terminalList ?? [],
        agents: snap.agents ?? [],
        sessions: coordinator.sessions,
        spaceBindings: coordinator.spaceBindings,
        targetMachine: activeSpace?.machine ?? null,
      })
    : null;

  return renderPinnedErrorBanner(
    v_flex()
      .size_full()
      .bg(t.chrome)
      .text_size(12)
      .text_color(t.foreground)
      .child(header),
    activeBanner,
    t
  ).child(
    v_flex()
      .id("streams-body-session")
      .flex_1()
      .p(12)
      .gap(12)
      .overflow_y_scrollbar()
      .track_scroll(view.scrollSession)
      .when(resolvedView.isPreview && resolvedView.isUnopened, (el) =>
        el.child(
          v_flex()
            .px(8)
            .py(7)
            .gap(6)
            .rounded(5)
            .bg(t.raised)
            .border(1)
            .border_color(t.border)
            .text_size(11.5)
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .justify_between()
                .child(
                  div()
                    .id("session-preview-back-stream")
                    .px(5)
                    .py(2)
                    .rounded(4)
                    .text_color(t.muted)
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .on_click((_e, clickCx) => {
                      clickCx.stop_propagation();
                      coordinator.backToStream();
                    })
                    .child("← Stream")
                )
                .child(
                  div().text_size(10.5).text_color(t.dim).child("Unopened · read-only")
                )
            )
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .justify_between()
                .child(
                  (() => {
                    const isResumingPreview = coordinator.isPending(`resume:${session.key}`);
                    return div()
                      .id("session-preview-resume")
                      .px(8)
                      .py(3)
                      .rounded(4)
                      .bg(isResumingPreview ? t.raised : t.accent)
                      .font_medium()
                      .text_size(11.5)
                      .text_color(isResumingPreview ? t.dim : t.background)
                      .when(!isResumingPreview, (btn) =>
                        btn.cursor_pointer().on_click((_e, clickCx) => {
                          clickCx.stop_propagation();
                          resumeSingleSession(clickCx, streamKey, session.key);
                        })
                      )
                      .child(isResumingPreview ? "Resuming…" : "▶ Resume");
                  })()
                )
                .when(resolvedView.canReturnToCurrent, (bar) =>
                  bar.child(
                    div()
                      .id("session-preview-back-current")
                      .px(6)
                      .py(2)
                      .rounded(4)
                      .text_color(t.accent)
                      .hover((s) => s.bg(t.hover))
                      .on_click((_e, clickCx) => {
                        clickCx.stop_propagation();
                        coordinator.returnToCurrent({ isEnrolled: resolvedView.isEnrolled });
                      })
                      .child("Back to current")
                  )
                )
            )
        )
      )
      .when(Boolean(streamLabel) || Boolean(sessionForeignHost) || sessionWritable, (el) =>
        el.child(
          h_flex()
            .gap(6)
            .items_center()
            .justify_between()
            .when(Boolean(streamLabel), (row) =>
              row.child(
                h_flex()
                  .id("session-stream-breadcrumb")
                  .min_w(0)
                  .px(5)
                  .py(2)
                  .gap(5)
                  .items_center()
                  .rounded(4)
                  .text_size(11.5)
                  .text_color(t.muted)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, clickCx) => {
                    clickCx.stop_propagation();
                    if (resolvedView.isPreview) {
                      coordinator.backToStream();
                    } else {
                      coordinator.setView("stream");
                    }
                  })
                  .child(div().flex_none().text_color(t.accent).child("≋"))
                  .child(div().truncate().child(streamLabel))
              )
            )
            .when(!streamLabel, (row) => row.child(div().flex_1()))
            .child(
              h_flex()
                .flex_none()
                .gap(4)
                .items_center()
                .when(Boolean(sessionForeignHost), (right) =>
                  right.child(foreignHostChip(sessionForeignHost, t, "session-header-host"))
                )
                .when(isSessionMoving, (right) =>
                  right.child(
                    div()
                      .id("session-header-moving")
                      .flex_none()
                      .text_size(10.5)
                      .text_color(t.dim)
                      .child("Moving…")
                  )
                )
                .when(!isSessionMoving && sessionWritable, (right) => {
                  const moveTrigger = div()
                    .id("session-stream-move-btn")
                    .flex_none()
                    .px(6)
                    .py(2)
                    .rounded(4)
                    .cursor_pointer()
                    .text_size(11)
                    .text_color(isSessionMoveOpen ? t.foreground : t.muted)
                    .when(isSessionMoveOpen, (btn) => btn.bg(t.hover))
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .tooltip("Move session to another stream")
                    .on_mouse_down("left", (_e, downCx) => downCx.stop_propagation())
                    .on_click((_e, clickCx) => {
                      clickCx.stop_propagation();
                      if (isSessionMoveOpen) {
                        view.interaction = null;
                        clickCx.notify();
                        return;
                      }
                      openMoveMenu(
                        view,
                        {
                          sessionKey: session.key,
                          sourceStreamKey: streamKey,
                          sessionTitle: session.title,
                        },
                        clickCx
                      );
                    })
                    .child("Move…");
                  return right.child(
                    isSessionMoveOpen
                      ? renderMovePopover(view, {
                          id: `session-move-pop-${session.id}`,
                          trigger: moveTrigger,
                          snap,
                          t,
                        })
                      : moveTrigger
                  );
                })
            )
        )
      )
      .child(
        v_flex()
          .gap(8)
          .child(
            (() => {
              const isRenamingSession =
                view.interaction?.kind === "rename" &&
                view.interaction.entityKind === "session" &&
                view.interaction.key === session.key;
              const isSessionRenamePending = coordinator.isPending(`rename:${session.key}`);
              const sessionMenuId = `session-actions-${session.key}`;
              const sessionMenuOpen = isMenuOpen(view, sessionMenuId);
              return h_flex()
                .gap(6)
                .items_center()
                .when(Boolean(sessionIcon), (el) => el.child(sessionIcon))
                .child(
                  isRenamingSession
                    ? renderInlineRename(view, t, { id: "session-title-rename" })
                    : div()
                        .id("session-header-title")
                        .flex_1()
                        .min_w(0)
                        .truncate()
                        .font_semibold()
                        .text_size(13.5)
                        .when(isSessionRenamePending, (el) => el.text_color(t.dim))
                        .when(sessionWritable && !isSessionRenamePending, (el) =>
                          el
                            .tooltip("Double-click to rename")
                            .on_mouse_down("left", (ev, downCx) => {
                              if (ev.click_count === 2) {
                                downCx.stop_propagation();
                                startRename(
                                  view,
                                  {
                                    kind: "session",
                                    key: session.key,
                                    streamKey,
                                    title: session.title,
                                  },
                                  downCx
                                );
                              }
                            })
                        )
                        .child(
                          isSessionRenamePending ? `${session.title}…` : session.title
                        )
                )
                .when(!isRenamingSession && Boolean(liveAgeLabel), (row) =>
                  row.child(
                    h_flex()
                      .id("session-header-age-live")
                      .flex_none()
                      .gap(4)
                      .items_center()
                      .tooltip(formatActivityTooltip(sessionActivity))
                      .child(div().size(4).rounded(99).bg(t.accent))
                      .child(div().text_size(10.5).text_color(t.muted).child(liveAgeLabel))
                  )
                )
                .when(!isRenamingSession, (row) =>
                  row
                    .child(
                      (() => {
                        if (!sessionWritable) {
                          return statusBadge(effectiveStatus, t)
                            .id("session-header-status-ro")
                            .tooltip(sessionForeignHost.tooltip);
                        }
                        if (coordinator.isPending(`status:${session.key}`)) {
                          return statusDropdownBadge(effectiveStatus, t, { pending: true })
                            .id("session-header-status-pending")
                            .tooltip("Updating status…");
                        }
                        const statusMenuId = `session-status-${session.key}`;
                        return renderMenuPopover(view, {
                          id: statusMenuId,
                          width: 155,
                          anchor: "top_right",
                          t,
                          items: () =>
                            buildStatusMenuItems({
                              sessionKey: session.key,
                              streamKey,
                              status: session.status,
                            }),
                          trigger: statusDropdownBadge(effectiveStatus, t, {
                            open: isMenuOpen(view, statusMenuId),
                          })
                            .id("session-header-status-btn")
                            .tooltip("Change status"),
                        });
                      })()
                    )
                    .when(typeof buildSessionHeaderMenuItems === "function", (r) =>
                      r.child(
                        renderMenuPopover(view, {
                          id: sessionMenuId,
                          width: 190,
                          anchor: "top_right",
                          t,
                          items: () =>
                            buildSessionHeaderMenuItems({
                              session,
                              streamKey,
                              livePane: tabPane?.pane ?? null,
                              isUnopened: resolvedView.isUnopened,
                              writable: sessionWritable,
                            }),
                          trigger: div()
                            .id("session-menu-btn")
                            .flex_none()
                            .px(5)
                            .py(2)
                            .rounded(4)
                            .cursor_pointer()
                            .text_color(sessionMenuOpen ? t.foreground : t.muted)
                            .when(sessionMenuOpen, (el) => el.bg(t.hover))
                            .hover((s) => s.bg(t.hover).text_color(t.foreground))
                            .child("⋮"),
                        })
                      )
                    )
                );
            })()
          )
          .when(spaceStatus?.kind === "other-space", (el) =>
            el.child(
              h_flex()
                .id("session-space-mismatch")
                .px(8)
                .py(6)
                .gap(8)
                .items_center()
                .justify_between()
                .rounded(5)
                .bg(t.raised)
                .border(1)
                .border_color(t.border)
                .text_size(11)
                .child(
                  v_flex()
                    .flex_1()
                    .min_w(0)
                    .gap(2)
                    .child(
                      div()
                        .text_color(t.muted)
                        .child(
                          `Tab in "${spaceStatus.currentSpace.name || "this space"}" · stream open in "${spaceStatus.targetSpace.name || "another space"}"`
                        )
                    )
                    .when(spaceStatus.foldersDiffer && Boolean(spaceStatus.targetSpace.folder), (col) =>
                      col.child(
                        div()
                          .text_size(10.5)
                          .text_color(t.working)
                          .truncate()
                          .tooltip(`Target space folder: ${spaceStatus.targetSpace.folder}`)
                          .child(
                            `Different folder · ${folder(spaceStatus.targetSpace.folder, activeSpace?.machine ?? null)}`
                          )
                      )
                    )
                )
                .child(
                  div()
                    .id("session-space-go")
                    .flex_none()
                    .px(7)
                    .py(3)
                    .rounded(4)
                    .cursor_pointer()
                    .bg(t.background)
                    .border(1)
                    .border_color(t.border)
                    .text_size(10.5)
                    .text_color(t.accent)
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, clickCx) => {
                      clickCx.stop_propagation();
                      run("space.select", { id: spaceStatus.targetSpace.id });
                    })
                    .child("Go to space")
                )
            )
          )
          .when(spaceStatus?.kind === "shared-space", (el) =>
            el.child(
              div()
                .id("session-space-shared")
                .text_size(11)
                .text_color(t.dim)
                .child(
                  spaceStatus.otherStreamCount > 0
                    ? `Sharing "${spaceStatus.currentSpace.name || "this space"}" with ${spaceStatus.otherStreamCount === 1 ? "another stream" : `${spaceStatus.otherStreamCount} other streams`}`
                    : `"${spaceStatus.currentSpace.name || "This space"}" is bound to another stream`
                )
            )
          )
          .when(!session.detail, (el) =>
            el.child(
              div()
                .text_size(11.5)
                .text_color(t.dim)
                .child("Loading Session details…")
            )
          )
          .when(
            session.detail &&
              !resolvedView.isUnopened &&
              !isRefreshing &&
              session.status !== "done" &&
              session.status !== "closed" &&
              !session.recap &&
              !session.next &&
              references.length === 0,
            (el) =>
              el.child(
                div()
                  .text_size(11.5)
                  .text_color(t.dim)
                  .child("Waiting for first checkpoint…")
              )
          )
          .when(Boolean(session.recap), (el) =>
            el.child(
              v_flex()
                .gap(2)
                .child(div().text_size(10.5).font_medium().text_color(t.dim).child("Recap"))
                .child(div().text_size(12).text_color(t.foreground).child(session.recap))
            )
          )
          .when(Boolean(session.next), (el) =>
            el.child(
              v_flex()
                .gap(2)
                .child(div().text_size(10.5).font_medium().text_color(t.dim).child("Next"))
                .child(div().text_size(11.5).text_color(t.muted).child(session.next))
            )
          )
      )
      .when(references.length > 0, (el) => el.child(renderReferencesSection(references)))
  );
}
