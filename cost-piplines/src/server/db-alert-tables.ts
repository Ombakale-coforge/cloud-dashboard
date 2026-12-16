import type { PrismaClient } from '@prisma/client';

export async function ensureAlertTablesExist(client: PrismaClient | any): Promise<void> {
  if (!client || typeof client.$executeRawUnsafe !== 'function') {
    return;
  }

  try {
    const ddl = `
IF OBJECT_ID('dbo.azure_subscription_budgets', 'U') IS NULL
BEGIN
    CREATE TABLE [dbo].[azure_subscription_budgets] (
        [id] INT IDENTITY(1,1) NOT NULL,
        [subscription_id] NVARCHAR(100) NOT NULL,
        [subscription_name] NVARCHAR(255) NULL,
        [budget_name] NVARCHAR(255) NULL,
        [budget_resource_id] NVARCHAR(450) NOT NULL,
        [scope_type] NVARCHAR(32) NOT NULL CONSTRAINT [DF_azure_sub_budgets_scope] DEFAULT ('SUBSCRIPTION'),
        [resource_group] NVARCHAR(255) NULL,
        [category] NVARCHAR(32) NOT NULL CONSTRAINT [DF_azure_sub_budgets_cat] DEFAULT ('Cost'),
        [filter_json] NVARCHAR(2048) NULL,
        [amount] DECIMAL(18,2) NULL,
        [azure_current_spend] DECIMAL(18,2) NULL,
        [azure_forecast_spend] DECIMAL(18,2) NULL,
        [currency] NVARCHAR(16) NOT NULL CONSTRAINT [DF_azure_sub_budgets_curr] DEFAULT ('INR'),
        [time_grain] NVARCHAR(32) NOT NULL CONSTRAINT [DF_azure_sub_budgets_grain] DEFAULT ('Monthly'),
        [start_date] DATETIME2 NULL,
        [end_date] DATETIME2 NULL,
        [thresholds] NVARCHAR(512) NULL,
        [contact_emails] NVARCHAR(1024) NULL,
        [status] NVARCHAR(32) NOT NULL CONSTRAINT [DF_azure_sub_budgets_status] DEFAULT ('BUDGETED'),
        [error_message] NVARCHAR(1024) NULL,
        [last_notified_threshold] NVARCHAR(32) NULL,
        [last_notified_month] CHAR(7) NULL,
        [last_notified_at] DATETIME2 NULL,
        [last_synced_at] DATETIME2 NOT NULL CONSTRAINT [DF_azure_sub_budgets_synced] DEFAULT SYSUTCDATETIME(),
        CONSTRAINT [PK_azure_subscription_budgets] PRIMARY KEY CLUSTERED ([id])
    );
    CREATE UNIQUE NONCLUSTERED INDEX [azure_sub_budget_res_id_unique] ON [dbo].[azure_subscription_budgets]([budget_resource_id]);
    CREATE NONCLUSTERED INDEX [azure_sub_budget_sub_idx] ON [dbo].[azure_subscription_budgets]([subscription_id]);
END;

IF OBJECT_ID('dbo.cloud_account_budgets', 'U') IS NULL
BEGIN
    CREATE TABLE [dbo].[cloud_account_budgets] (
        [id] INT IDENTITY(1,1) NOT NULL,
        [cloud_provider] NVARCHAR(16) NOT NULL,
        [account_id] NVARCHAR(128) NOT NULL,
        [account_name] NVARCHAR(255) NOT NULL,
        [parent_account_id] NVARCHAR(128) NULL,
        [monthly_budget] DECIMAL(18,2) NOT NULL,
        [billing_currency] NVARCHAR(8) NOT NULL CONSTRAINT [DF_cloud_account_budgets_currency] DEFAULT ('USD'),
        [alert_email] NVARCHAR(512) NOT NULL,
        [contact_name] NVARCHAR(255) NULL,
        [is_active] BIT NOT NULL CONSTRAINT [DF_cloud_account_budgets_active] DEFAULT 1,
        [last_notified_threshold] NVARCHAR(32) NULL,
        [last_notified_month] CHAR(7) NULL,
        [last_notified_at] DATETIME2 NULL,
        [last_manual_email_at] DATETIME2 NULL,
        [created_at] DATETIME2 NOT NULL CONSTRAINT [DF_cloud_account_budgets_created_at] DEFAULT SYSUTCDATETIME(),
        [updated_at] DATETIME2 NOT NULL CONSTRAINT [DF_cloud_account_budgets_updated_at] DEFAULT SYSUTCDATETIME(),
        CONSTRAINT [PK_cloud_account_budgets] PRIMARY KEY CLUSTERED ([id])
    );
    CREATE UNIQUE NONCLUSTERED INDEX [cloud_account_budgets_unique] ON [dbo].[cloud_account_budgets]([cloud_provider], [account_id]);
    CREATE NONCLUSTERED INDEX [cloud_account_budgets_provider_idx] ON [dbo].[cloud_account_budgets]([cloud_provider]);
END;

IF OBJECT_ID('dbo.azure_daily_burst_alerts', 'U') IS NULL
BEGIN
    CREATE TABLE [dbo].[azure_daily_burst_alerts] (
        [id] INT IDENTITY(1,1) NOT NULL,
        [evaluation_date] CHAR(10) NOT NULL,
        [previous_month] CHAR(7) NOT NULL,
        [subscription_id] NVARCHAR(100) NOT NULL,
        [subscription_name] NVARCHAR(255) NOT NULL,
        [previous_month_cost] DECIMAL(18,2) NOT NULL,
        [current_day_cost] DECIMAL(18,2) NOT NULL,
        [percent_of_prev_month] DECIMAL(10,2) NOT NULL,
        [billing_currency] NVARCHAR(8) NOT NULL CONSTRAINT [DF_azure_daily_burst_currency] DEFAULT ('INR'),
        [threshold_percent] DECIMAL(6,2) NOT NULL,
        [min_cost_floor] DECIMAL(18,2) NOT NULL,
        [top_drivers_json] NVARCHAR(MAX) NULL,
        [recipients] NVARCHAR(1024) NOT NULL,
        [used_fallback_email] BIT NOT NULL CONSTRAINT [DF_azure_daily_burst_fallback] DEFAULT 0,
        [transport] NVARCHAR(32) NOT NULL,
        [sent] BIT NOT NULL CONSTRAINT [DF_azure_daily_burst_sent] DEFAULT 0,
        [error_message] NVARCHAR(1024) NULL,
        [created_at] DATETIME2 NOT NULL CONSTRAINT [DF_azure_daily_burst_created_at] DEFAULT SYSUTCDATETIME(),
        CONSTRAINT [PK_azure_daily_burst_alerts] PRIMARY KEY CLUSTERED ([id])
    );
    CREATE UNIQUE NONCLUSTERED INDEX [azure_daily_burst_unique] ON [dbo].[azure_daily_burst_alerts]([evaluation_date], [subscription_id]);
    CREATE NONCLUSTERED INDEX [azure_daily_burst_date_idx] ON [dbo].[azure_daily_burst_alerts]([evaluation_date]);
END;

IF COL_LENGTH('dbo.azure_daily_burst_alerts', 'previous_month') IS NULL
    ALTER TABLE [dbo].[azure_daily_burst_alerts] ADD [previous_month] CHAR(7) NULL;
IF COL_LENGTH('dbo.azure_daily_burst_alerts', 'previous_month_cost') IS NULL
    ALTER TABLE [dbo].[azure_daily_burst_alerts] ADD [previous_month_cost] DECIMAL(18,2) NULL;
IF COL_LENGTH('dbo.azure_daily_burst_alerts', 'percent_of_prev_month') IS NULL
    ALTER TABLE [dbo].[azure_daily_burst_alerts] ADD [percent_of_prev_month] DECIMAL(10,2) NULL;
IF COL_LENGTH('dbo.azure_daily_burst_alerts', 'min_cost_floor') IS NULL
    ALTER TABLE [dbo].[azure_daily_burst_alerts] ADD [min_cost_floor] DECIMAL(18,2) NULL;

IF OBJECT_ID('dbo.alert_review_queue', 'U') IS NULL
BEGIN
    CREATE TABLE [dbo].[alert_review_queue] (
        [id] INT IDENTITY(1,1) NOT NULL,
        [run_date] CHAR(10) NOT NULL,
        [alert_kind] NVARCHAR(32) NOT NULL,
        [dedup_key] NVARCHAR(255) NOT NULL,
        [cloud_provider] NVARCHAR(16) NOT NULL,
        [account_id] NVARCHAR(128) NOT NULL,
        [account_name] NVARCHAR(255) NOT NULL,
        [budget_name] NVARCHAR(255) NULL,
        [scope_label] NVARCHAR(255) NULL,
        [evaluation_period] NVARCHAR(32) NOT NULL,
        [metric_summary] NVARCHAR(512) NOT NULL,
        [subject] NVARCHAR(512) NOT NULL,
        [intended_to] NVARCHAR(1024) NOT NULL,
        [intended_cc] NVARCHAR(1024) NULL,
        [recipient_sources] NVARCHAR(255) NULL,
        [used_fallback] BIT NOT NULL CONSTRAINT [DF_alert_review_queue_fallback] DEFAULT 0,
        [html_content] NVARCHAR(MAX) NOT NULL,
        [text_content] NVARCHAR(MAX) NULL,
        [digest_sent] BIT NOT NULL CONSTRAINT [DF_alert_review_queue_sent] DEFAULT 0,
        [digest_sent_at] DATETIME2 NULL,
        [created_at] DATETIME2 NOT NULL CONSTRAINT [DF_alert_review_queue_created] DEFAULT SYSUTCDATETIME(),
        CONSTRAINT [PK_alert_review_queue] PRIMARY KEY CLUSTERED ([id])
    );
    CREATE UNIQUE NONCLUSTERED INDEX [alert_review_queue_unique] ON [dbo].[alert_review_queue]([run_date], [alert_kind], [dedup_key]);
    CREATE NONCLUSTERED INDEX [alert_review_queue_run_date_idx] ON [dbo].[alert_review_queue]([run_date], [digest_sent]);
END;
`;

    await client.$executeRawUnsafe(ddl);

    // Upgrade existing azure_subscription_budgets tables in two separate batches
    // because SQL Server compiles each batch before runtime column additions apply.
    await client.$executeRawUnsafe(`
IF COL_LENGTH('dbo.azure_subscription_budgets', 'budget_resource_id') IS NULL
    ALTER TABLE [dbo].[azure_subscription_budgets] ADD [budget_resource_id] NVARCHAR(450) NULL;
IF COL_LENGTH('dbo.azure_subscription_budgets', 'scope_type') IS NULL
    ALTER TABLE [dbo].[azure_subscription_budgets] ADD [scope_type] NVARCHAR(32) NOT NULL CONSTRAINT [DF_azure_sub_budgets_scope] DEFAULT ('SUBSCRIPTION');
IF COL_LENGTH('dbo.azure_subscription_budgets', 'resource_group') IS NULL
    ALTER TABLE [dbo].[azure_subscription_budgets] ADD [resource_group] NVARCHAR(255) NULL;
IF COL_LENGTH('dbo.azure_subscription_budgets', 'category') IS NULL
    ALTER TABLE [dbo].[azure_subscription_budgets] ADD [category] NVARCHAR(32) NOT NULL CONSTRAINT [DF_azure_sub_budgets_cat] DEFAULT ('Cost');
IF COL_LENGTH('dbo.azure_subscription_budgets', 'filter_json') IS NULL
    ALTER TABLE [dbo].[azure_subscription_budgets] ADD [filter_json] NVARCHAR(2048) NULL;
IF COL_LENGTH('dbo.azure_subscription_budgets', 'azure_current_spend') IS NULL
    ALTER TABLE [dbo].[azure_subscription_budgets] ADD [azure_current_spend] DECIMAL(18,2) NULL;
IF COL_LENGTH('dbo.azure_subscription_budgets', 'azure_forecast_spend') IS NULL
    ALTER TABLE [dbo].[azure_subscription_budgets] ADD [azure_forecast_spend] DECIMAL(18,2) NULL;
IF COL_LENGTH('dbo.azure_subscription_budgets', 'currency') IS NULL
    ALTER TABLE [dbo].[azure_subscription_budgets] ADD [currency] NVARCHAR(16) NOT NULL CONSTRAINT [DF_azure_sub_budgets_curr] DEFAULT ('INR');
IF COL_LENGTH('dbo.azure_subscription_budgets', 'last_notified_threshold') IS NULL
    ALTER TABLE [dbo].[azure_subscription_budgets] ADD [last_notified_threshold] NVARCHAR(32) NULL;
IF COL_LENGTH('dbo.azure_subscription_budgets', 'last_notified_month') IS NULL
    ALTER TABLE [dbo].[azure_subscription_budgets] ADD [last_notified_month] CHAR(7) NULL;
IF COL_LENGTH('dbo.azure_subscription_budgets', 'last_notified_at') IS NULL
    ALTER TABLE [dbo].[azure_subscription_budgets] ADD [last_notified_at] DATETIME2 NULL;
`);

    await client.$executeRawUnsafe(`
UPDATE [dbo].[azure_subscription_budgets]
SET [budget_resource_id] = LOWER(LEFT([subscription_id] + '/' + ISNULL([budget_name], CAST([id] AS NVARCHAR(20))), 450))
WHERE [budget_resource_id] IS NULL;

IF COLUMNPROPERTY(OBJECT_ID('dbo.azure_subscription_budgets'), 'budget_resource_id', 'AllowsNull') = 1
    ALTER TABLE [dbo].[azure_subscription_budgets] ALTER COLUMN [budget_resource_id] NVARCHAR(450) NOT NULL;

IF EXISTS (
    SELECT 1 FROM sys.key_constraints
    WHERE name = 'azure_sub_budget_unique' AND parent_object_id = OBJECT_ID('dbo.azure_subscription_budgets')
)
    ALTER TABLE [dbo].[azure_subscription_budgets] DROP CONSTRAINT [azure_sub_budget_unique];
ELSE IF EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = 'azure_sub_budget_unique' AND object_id = OBJECT_ID('dbo.azure_subscription_budgets')
)
    DROP INDEX [azure_sub_budget_unique] ON [dbo].[azure_subscription_budgets];

IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = 'azure_sub_budget_res_id_unique' AND object_id = OBJECT_ID('dbo.azure_subscription_budgets')
)
    CREATE UNIQUE NONCLUSTERED INDEX [azure_sub_budget_res_id_unique] ON [dbo].[azure_subscription_budgets]([budget_resource_id]);
`);
  } catch (err: any) {
    console.warn('[DB] Table creation check warning:', err.message);
  }
}
