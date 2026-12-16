import type { RefObject } from "react";
import { ArrowUpRight, Pause, Play, Plus, RotateCw, Square, Trash2 } from "lucide-react";
import type { MqttPeriodicTaskSnapshot } from "../../core/types";
import { formatPeriodicInterval } from "./mqttHelpers";

interface MqttPeriodicTasksPanelProps {
  bodyRef?: RefObject<HTMLDivElement>;
  bodyHeight?: number;
  connected: boolean;
  tasks: MqttPeriodicTaskSnapshot[];
  busyTaskIds?: Set<string>;
  onToggleTask: (taskId: string, running: boolean) => void;
  onDeleteTask: (taskId: string) => void;
  onStopAll: () => void;
  onLoadIntoEditor: (task: MqttPeriodicTaskSnapshot) => void;
  onCreateNew: () => void;
}

export function MqttPeriodicTasksPanel({
  bodyRef,
  bodyHeight,
  connected,
  tasks,
  busyTaskIds,
  onToggleTask,
  onDeleteTask,
  onStopAll,
  onLoadIntoEditor,
  onCreateNew,
}: MqttPeriodicTasksPanelProps) {
  const runningCount = tasks.filter((t) => t.running).length;

  return (
    <div
      ref={bodyRef}
      className="mq-peek-body mq-loops-body"
      style={bodyHeight ? { height: `${bodyHeight}px` } : undefined}
    >
      <div className="mq-loops-bar">
        <span className="mq-loops-summary">
          {tasks.length === 0
            ? "由 Rust 后台精确调度，收起面板或切设备时持续运行，断连自动停止"
            : runningCount > 0
              ? `${runningCount} 路运行中 · 共 ${tasks.length} 路（Rust 后台调度）`
              : `共 ${tasks.length} 路循环任务 · 当前均已停止`}
        </span>
        <div className="mq-loops-bar-ops">
          <button
            type="button"
            className="mq-hbtn"
            onClick={onCreateNew}
            title="回到编辑区新建一条循环任务"
          >
            <Plus className="ic xs" />
            <span>新建循环</span>
          </button>
          {runningCount > 0 && (
            <button
              type="button"
              className="mq-hbtn is-danger"
              onClick={onStopAll}
              title="停止当前设备所有运行中的循环任务"
            >
              <Square className="ic xs" />
              <span>全部停止</span>
            </button>
          )}
        </div>
      </div>

      {tasks.length === 0 ? (
        <div className="mq-loops-empty">
          <RotateCw className="ic sm muted" />
          <span>暂无循环发送任务</span>
          <button type="button" className="btn xs primary" onClick={onCreateNew}>
            <Plus className="ic xs" />
            <span>从当前编辑创建循环</span>
          </button>
        </div>
      ) : (
        <div className="mq-loops-list">
          {tasks.map((task) => {
            const finished =
              !task.running && task.maxCount !== null && task.sentCount >= task.maxCount;
            const busy = busyTaskIds?.has(task.id) ?? false;
            const canStart = connected && !busy;
            const statusText = task.running
              ? "运行中"
              : task.lastError
                ? "已中断"
                : finished
                  ? "已完成"
                  : "已暂停";

            return (
              <div
                key={task.id}
                className={`mq-loop-row ${task.running ? "is-running" : ""} ${
                  task.lastError ? "is-err" : ""
                }`}
              >
                <span
                  className={`mq-loop-dot ${
                    task.running ? "is-run" : task.lastError ? "is-err" : "is-idle"
                  }`}
                  aria-hidden="true"
                />

                <div className="mq-loop-main">
                  <div className="mq-loop-top">
                    <span className="mq-loop-name" title={task.name}>
                      {task.name}
                    </span>
                    <span className="mq-loop-topic mono" title={task.topic}>
                      {task.topic}
                    </span>
                  </div>

                  <div className="mq-loop-meta mono">
                    <span className="mq-loop-chip">每 {formatPeriodicInterval(task.intervalMs)}</span>
                    <span className="mq-loop-chip">Q{task.qos}</span>
                    {task.retain && <span className="mq-loop-chip">Retain</span>}
                    <span>
                      已发 {task.maxCount ? `${task.sentCount}/${task.maxCount}` : `#${task.sentCount}`}
                    </span>
                    <span
                      className={`mq-loop-state ${task.lastError ? "is-err" : ""}`}
                      title={task.lastError ?? undefined}
                    >
                      {task.lastError ? `${statusText} · ${task.lastError}` : statusText}
                    </span>
                  </div>
                </div>

                <div className="mq-loop-ops">
                  <button
                    type="button"
                    className="mq-hbtn"
                    disabled={task.running ? busy : !canStart}
                    onClick={() => onToggleTask(task.id, !task.running)}
                    title={
                      task.running
                        ? "暂停此循环任务"
                        : connected
                          ? finished
                            ? "重置计数并重新运行"
                            : "继续运行此循环任务"
                          : "请先连接 MQTT Broker"
                    }
                  >
                    {task.running ? <Pause className="ic xs" /> : <Play className="ic xs" />}
                    <span>{task.running ? "暂停" : finished ? "重跑" : "继续"}</span>
                  </button>
                  <button
                    type="button"
                    className="mq-hbtn"
                    onClick={() => onLoadIntoEditor(task)}
                    title="将该任务的 Topic 与内容载入编辑区"
                  >
                    <ArrowUpRight className="ic xs" />
                    <span>载入</span>
                  </button>
                  <button
                    type="button"
                    className="mini mq-loop-del"
                    disabled={busy}
                    onClick={() => onDeleteTask(task.id)}
                    title="停止并删除该循环任务"
                  >
                    <Trash2 className="ic xs" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
