-- TAN-11128：记录派单模型的来源，区分「用户显式指定」与「Daxe 自动选型」。
-- 自动选型不能变成对执行端的死命令：本机没有该模型时应允许换用本机可用模型。
ALTER TABLE schedule_dispatches ADD COLUMN model_selection TEXT;
