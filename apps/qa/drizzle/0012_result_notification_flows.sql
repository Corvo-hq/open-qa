CREATE TABLE "qa"."result_notification_flows" (
	"project_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"channel" text DEFAULT 'pr' NOT NULL,
	"flow" text NOT NULL,
	"outcome" text,
	"completed_at" timestamp with time zone,
	"abandoned_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "result_notification_flows_project_id_batch_id_flow_pk" PRIMARY KEY("project_id","batch_id","flow"),
	CONSTRAINT "result_notification_flow_channel" CHECK ("qa"."result_notification_flows"."channel" = 'pr'),
	CONSTRAINT "result_notification_flow_attempts" CHECK ("qa"."result_notification_flows"."attempts" BETWEEN 0 AND 5),
	CONSTRAINT "result_notification_flow_outcome" CHECK ("qa"."result_notification_flows"."outcome" IN ('delivered','superseded')),
	CONSTRAINT "result_notification_flow_completion" CHECK (("qa"."result_notification_flows"."outcome" IS NULL) = ("qa"."result_notification_flows"."completed_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "qa"."result_notification_flows" ADD CONSTRAINT "result_notification_flows_project_id_batch_id_channel_result_notifications_project_id_batch_id_channel_fk" FOREIGN KEY ("project_id","batch_id","channel") REFERENCES "qa"."result_notifications"("project_id","batch_id","channel") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "result_notification_flow_delivered" ON "qa"."result_notification_flows" USING btree ("project_id","flow") WHERE "qa"."result_notification_flows"."outcome" = 'delivered';--> statement-breakpoint
-- Completed legacy receipts cover all their final flows, either by delivery or supersession.
-- Preserve pending/abandoned budgets; their partial external successes cannot be inferred.
WITH legacy AS (
  SELECT DISTINCT n.project_id,n.batch_id,n.channel,n.context,r.flow,
    n.completed_at,n.abandoned_at,n.attempts,n.available_at,b.created_at
  FROM qa.result_notifications n
  JOIN qa.batches b ON b.project_id=n.project_id AND b.id=n.batch_id
  JOIN qa.runs r ON r.project_id=n.project_id AND r.batch_id=n.batch_id
  WHERE n.channel='pr' AND n.context->>'source'='new-flow'
    AND NOT EXISTS (SELECT 1 FROM qa.jobs j WHERE j.project_id=r.project_id AND j.retry_of=r.id)
), completed AS (
  SELECT project_id,batch_id,flow,
    row_number() OVER (
      PARTITION BY project_id,context->>'repository',context->>'pullRequest',flow
      ORDER BY created_at DESC,batch_id DESC
    ) AS position
  FROM legacy WHERE completed_at IS NOT NULL
)
INSERT INTO qa.result_notification_flows
  (project_id,batch_id,channel,flow,outcome,completed_at,abandoned_at,attempts,available_at)
SELECT l.project_id,l.batch_id,l.channel,l.flow,
  CASE WHEN c.position=1 THEN 'delivered' WHEN c.position>1 THEN 'superseded' ELSE NULL END,
  l.completed_at,l.abandoned_at,l.attempts,l.available_at
FROM legacy l LEFT JOIN completed c
  ON c.project_id=l.project_id AND c.batch_id=l.batch_id AND c.flow=l.flow;
