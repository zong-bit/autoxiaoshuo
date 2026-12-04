// 任务视图顶部的动作：**继续任务**（续跑）/ **对话**（与总控对话）/ 改**正文起始时间**。
// 唯一一份实现：都走 api.dart 的写接口，结果**如实提示**（服务端原话直接显示，不造提示）。
// 注：**音频参考不在本文件**——它属于「任务集」（新建任务时随任务集带上/在任务集里改，见 widgets/new_job.dart 与 presets_view.dart）。
import 'package:flutter/material.dart';

import '../api.dart';
import '../models.dart';
import '../platform/pick_files.dart';
import 'intervene_chat.dart';

void _snack(BuildContext context, String message) {
  if (!context.mounted) return;
  ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(message), duration: const Duration(seconds: 8)));
}

// 继续任务：POST /api/jobs/<id>/resume。正在跑 → 服务端 409，原话提示。
Future<bool> resumeJobFlow(BuildContext context, Api api, Job job) async {
  try {
    final res = await api.resumeJob(job.id);
    if (!context.mounted) return false;
    final note = (res['note'] ?? '').toString();
    _snack(context, note.isEmpty ? '已从当前状态续跑（已完成产物不重做）' : '$note（任务：${job.id}）');
    return true;
  } on ApiException catch (e) {
    if (!context.mounted) return false;
    _snack(context, '续跑失败：${e.message}');
    return false;
  }
}

// 「对话」＝打开**聊天窗**，直接给总控（导演）说一句话（实现只在 widgets/intervene_chat.dart）。
// 发送仍走既有写接口 POST /api/jobs/<id>/directives（落盘、下一轮带上）；窗口内如实提示是否送达/未运行。
Future<bool> interveneFlow(BuildContext context, Api api, Job job) => showInterveneChat(context, api, job);

// 「用同一套再跑一次」：POST /api/jobs/<id>/rerun —— 用该任务的原文＋图新建一个任务并开始（不复制旧任务产物）。
// 成功返回**新任务 id**（调用方据此刷新/选中）；失败返回 null 并如实提示原因。
Future<String?> rerunJobFlow(BuildContext context, Api api, Job job) async {
  try {
    final res = await api.rerunJob(job.id);
    final newId = (res['jobId'] ?? '').toString();
    if (context.mounted) {
      final note = (res['note'] ?? '').toString();
      _snack(context, note.isEmpty ? '已用同一套新建任务并开始' : note);
    }
    return newId.isEmpty ? null : newId;
  } on ApiException catch (e) {
    if (context.mounted) _snack(context, '复跑失败：${e.message}');
    return null;
  }
}

// 「补参考图」：把本地图片上传进该任务 uploads/，并落一条介入指令告诉总控"这是用户给的图"。
// 用户要求（2026-10-20）：参考图由用户提供，agent 只负责说清"要什么图、用来做什么"，不自动出图。
Future<bool> uploadJobRefsFlow(BuildContext context, Api api, Job job) async {
  try {
    final picks = await pickLocalFiles();
    if (picks.isEmpty) return false;
    final names = await api.uploadRefs(job.id, picks);
    if (!context.mounted) return false;
    if (names.isEmpty) {
      _snack(context, '上传失败：服务端没有返回文件名');
      return false;
    }
    try {
      await api.addDirective(job.id, '已补参考图：${names.join('、')}。请把它们当作我提供的参考图（按图里的内容用），不要再自己生成同一项。');
    } catch (_) {
      // 图已落盘；指令没送达不影响下一轮看到 uploads/
    }
    if (!context.mounted) return true;
    _snack(context, '已上传 ${names.length} 张参考图：${names.join('、')}${job.running ? '' : '；点「继续任务」让它接着跑'}');
    return true;
  } on ApiException catch (e) {
    if (context.mounted) _snack(context, '上传参考图失败：${e.message}');
    return false;
  } catch (e) {
    if (context.mounted) _snack(context, '上传参考图失败：$e');
    return false;
  }
}

// 改正文起始时间：PUT /api/jobs/<id>/settings（运行中/停下后都能改；空＝清空为"未指定"）。
Future<bool> editStartTimeFlow(BuildContext context, Api api, Job job) async {
  final controller = TextEditingController(text: job.storyStartTime);
  final value = await showDialog<String>(
    context: context,
    builder: (dialogContext) => AlertDialog(
      title: const Text('正文起始时间'),
      content: SizedBox(
        width: 480,
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
          const Text(
            '由你指定正文开头的时间。**不填＝未指定**（程序不会替你假定昼夜）。\n'
            '此后时间线如何变化，按正文描述走（正文写到天亮就按天亮）。',
            style: TextStyle(fontSize: 12.5, height: 1.5),
          ),
          const SizedBox(height: 10),
          TextField(
            controller: controller,
            autofocus: true,
            decoration: const InputDecoration(
              hintText: '例如：夜晚 / 清晨 / 雨夜；留空＝未指定',
              border: OutlineInputBorder(),
            ),
          ),
        ]),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.pop(dialogContext), child: const Text('取消')),
        FilledButton(onPressed: () => Navigator.pop(dialogContext, controller.text.trim()), child: const Text('保存')),
      ],
    ),
  );
  if (value == null) return false;
  try {
    final res = await api.putJobSettings(job.id, storyStartTime: value);
    if (!context.mounted) return false;
    final note = (res['note'] ?? '').toString();
    _snack(context, note.isEmpty ? '已更新正文起始时间' : note);
    return true;
  } on ApiException catch (e) {
    if (!context.mounted) return false;
    _snack(context, '修改失败：${e.message}');
    return false;
  }
}

