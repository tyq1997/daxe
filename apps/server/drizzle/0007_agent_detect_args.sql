-- TAN-9839 返工：探测参数与运行参数分离
-- probe 只能执行 --version（或预设指定的 detectArgs），绝不能执行运行时业务命令。

alter table agents add column detect_args text not null default '["--version"]';