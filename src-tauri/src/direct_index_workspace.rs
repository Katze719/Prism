use super::{Filters, Index, PlanFilters, StoreResult, rows};
use rusqlite::{OptionalExtension as _, params};
use serde_json::{Value, json};

const WORKSET: &str = "WITH selected AS (
    SELECT project,iid,updated,issue FROM records
    WHERE issue IS NOT NULL
      AND project IN (SELECT value FROM json_each(?1))
      AND (json_extract(issue,'$.confidential')=0 OR project IN (SELECT value FROM json_each(?2)))
      AND (json_array_length(?3)=0 OR project IN (SELECT value FROM json_each(?3)))
      AND (?4 IS NULL OR json_extract(issue,'$.state')=?4)
      AND (json_array_length(?5,'$.ids')=0 OR (
           SELECT count(*) FROM json_each(?5,'$.ids') AS requested
           WHERE (requested.value=0 AND json_array_length(issue,'$.assignees')=0)
               OR EXISTS(SELECT 1 FROM json_each(issue,'$.assignees') WHERE value->>'id'=requested.value)
      ) >= CASE WHEN ?5->>'$.any' THEN 1 ELSE json_array_length(?5,'$.ids') END)
      AND (json_array_length(?6)=0 OR coalesce(issue->>'$.milestone.id',0) IN (SELECT value FROM json_each(?6)))
      AND (?7 IS NULL OR EXISTS(SELECT 1 FROM json_each(issue,'$.labels') WHERE value=?7))
      AND (?8 IS NULL OR (?9 AND ('#'||iid)=?8) OR (NOT ?9 AND (
           instr(prism_lower(json_extract(issue,'$.title')),?8)>0
           OR (?10 AND (instr(prism_lower(json_extract(issue,'$.project')),?8)>0 OR instr('#'||iid,?8)>0)))))
      AND (?11 OR json_type(issue,'$.epic') IS NULL)
)";

const PLANNING: &str = "
    AND (?12 IS NULL OR (instr(issue->>'$.milestone.title','|')>0 AND trim(substr(issue->>'$.milestone.title',1,instr(issue->>'$.milestone.title','|')-1))=?12))
    AND (?13 IS NULL OR issue->>'$.author.id'=?13)
    AND (json_array_length(?14)=0
        OR (?15 AND EXISTS(SELECT 1 FROM json_each(issue,'$.labels') WHERE prism_lower(value) IN (SELECT value FROM json_each(?14))))
        OR (NOT ?15 AND NOT EXISTS(SELECT 1 FROM json_each(?14) AS requested
            WHERE NOT EXISTS(SELECT 1 FROM json_each(issue,'$.labels') WHERE prism_lower(value)=requested.value))))
    AND (json_array_length(?22,'$.states')=0 OR issue->>'$.state' IN (SELECT value FROM json_each(?22,'$.states')))
    AND (json_array_length(?22,'$.teams')=0 OR (instr(issue->>'$.milestone.title','|')>0
        AND trim(substr(issue->>'$.milestone.title',1,instr(issue->>'$.milestone.title','|')-1)) IN (SELECT value FROM json_each(?22,'$.teams'))))
    AND CASE ?16
        WHEN 'assign' THEN issue->>'$.state'='opened' AND json_array_length(issue,'$.assignees')=0
        WHEN 'milestone' THEN issue->>'$.state'='opened' AND issue->>'$.milestone.id' IS NULL
        WHEN 'time' THEN json_array_length(issue,'$.assignees')>0
            AND (?4 IS NOT NULL OR json_array_length(?22,'$.states')>0 OR issue->>'$.state'='opened')
            AND coalesce(issue->>'$.time.estimate',0)=0
        WHEN 'complete' THEN issue->>'$.state'='closed' AND (
            NOT EXISTS(SELECT 1 FROM json_each(issue,'$.labels') WHERE prism_lower(value)='completed')
            OR (project||':'||iid) IN (SELECT value FROM json_each(?17))
            OR (?18 IS NOT NULL AND issue->>'$.closedAt'>=?18))
        WHEN 'feedback' THEN EXISTS(SELECT 1 FROM json_each(issue,'$.labels') WHERE prism_lower(value)='feedback')
        ELSE TRUE
    END
    AND CASE ?21
        WHEN 'open' THEN issue->>'$.state'='opened' AND NOT EXISTS(SELECT 1 FROM json_each(issue,'$.labels') WHERE prism_lower(value)='in progress')
        WHEN 'progress' THEN issue->>'$.state'='opened' AND EXISTS(SELECT 1 FROM json_each(issue,'$.labels') WHERE prism_lower(value)='in progress')
        WHEN 'closed' THEN issue->>'$.state'='closed'
        ELSE TRUE
    END";

fn input(filters: &Filters) -> (Option<String>, bool) {
    let text = filters
        .q
        .as_deref()
        .map(str::trim)
        .filter(|q| !q.is_empty())
        .map(str::to_lowercase);
    let reference = text
        .as_deref()
        .and_then(|q| q.strip_prefix('#'))
        .is_some_and(|iid| !iid.is_empty() && iid.bytes().all(|byte| byte.is_ascii_digit()));
    (text, reference)
}

fn selections(filters: &Filters) -> (Value, Value, Value) {
    (
        json!(
            filters
                .projects
                .as_deref()
                .unwrap_or(filters.project.as_slice())
        ),
        json!({
            "ids": filters.assignees.as_deref().unwrap_or(filters.assignee.as_slice()),
            "any": filters.any_assignee,
        }),
        json!(
            filters
                .milestones
                .as_deref()
                .unwrap_or(filters.milestone.as_slice())
        ),
    )
}

impl Index {
    pub(super) fn workspace(
        &self,
        projects: &[i64],
        verified: &[i64],
        filters: &Filters,
        plan: Option<&PlanFilters>,
        offset: u32,
        size: u8,
    ) -> StoreResult<Value> {
        if size == 0 || size > 100 {
            return Err("Invalid workspace page.".into());
        }
        let (q, reference) = input(filters);
        let (project_ids, assignee_ids, milestone_ids) = selections(filters);
        let mut sql = self.db.prepare_cached(&format!(
            "{WORKSET} SELECT issue FROM selected WHERE TRUE {PLANNING}
            ORDER BY updated DESC, project, iid LIMIT ?19 OFFSET ?20"
        ))?;
        let labels = plan
            .map(|value| {
                value
                    .labels
                    .iter()
                    .map(|label| label.to_lowercase())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let recent = plan
            .map(|value| value.recent.as_slice())
            .unwrap_or_default();
        let plan_choices = json!({
            "teams": plan.map(|value| value.teams.as_slice()).unwrap_or_default(),
            "states": plan.map(|value| value.states.as_slice()).unwrap_or_default(),
        });
        let mut items = rows(
            &mut sql,
            params![
                json!(projects),
                json!(verified),
                project_ids,
                filters.state,
                assignee_ids,
                milestone_ids,
                filters.label,
                q,
                reference,
                plan.is_some(),
                plan.is_some_and(|value| value.include_epics),
                plan.and_then(|value| value.team.as_deref()),
                plan.and_then(|value| value.author),
                json!(labels),
                plan.is_some_and(|value| value.any_label),
                plan.map(|value| value.mode.as_str()),
                json!(recent),
                plan.and_then(|value| value.completed_since.as_deref()),
                u16::from(size).saturating_add(1),
                offset,
                plan.and_then(|value| value.lane.as_deref()),
                plan_choices
            ],
            |row| row.get::<_, Value>(0),
        )?;
        let items = items.as_array_mut().ok_or("Invalid workspace result.")?;
        let has_more = items.len() > usize::from(size);
        items.truncate(usize::from(size));
        Ok(json!({"items": items, "total": null, "hasMore": has_more}))
    }

    pub(super) fn overview(
        &self,
        projects: &[i64],
        verified: &[i64],
        filters: &Filters,
        from: &str,
        today: &str,
    ) -> StoreResult<Value> {
        let (q, reference) = input(filters);
        let (project_ids, assignee_ids, milestone_ids) = selections(filters);
        let scope = json!(projects);
        let private = json!(verified);
        let args = params![
            scope,
            private,
            project_ids,
            filters.state,
            assignee_ids,
            milestone_ids,
            filters.label,
            q,
            reference,
            false,
            false
        ];
        let counts = self.db.prepare_cached(&format!("{WORKSET} SELECT
            count(*) FILTER (WHERE issue->>'$.state'='opened'),
            count(*) FILTER (WHERE issue->>'$.state'='opened' AND issue->>'$.dueDate'<?12),
            count(*) FILTER (WHERE issue->>'$.state'='opened' AND json_array_length(issue,'$.assignees')=0),
            count(*) FILTER (WHERE issue->>'$.state'='closed') FROM selected"))?.query_row(
            params![scope, private, project_ids, filters.state, assignee_ids, milestone_ids, filters.label, q, reference, false, false, today],
            |row| Ok(json!({"open": row.get::<_, u32>(0)?, "overdue": row.get::<_, u32>(1)?,
                "unassigned": row.get::<_, u32>(2)?, "closed": row.get::<_, u32>(3)?})))?;
        let workload = rows(
            &mut self.db.prepare_cached(&format!(
                "{WORKSET}
            SELECT a.value,count(*),count(*) FILTER (WHERE issue->>'$.dueDate'<?12)
            FROM selected LEFT JOIN json_each(issue,'$.assignees') AS a
            WHERE issue->>'$.state'='opened' GROUP BY a.value->>'$.id'
            ORDER BY count(*) DESC, a.value->>'$.name' COLLATE NOCASE"
            ))?,
            params![
                scope,
                private,
                project_ids,
                filters.state,
                assignee_ids,
                milestone_ids,
                filters.label,
                q,
                reference,
                false,
                false,
                today
            ],
            |row| {
                Ok(
                    json!({"person":row.get::<_, Option<Value>>(0)?, "open":row.get::<_, u32>(1)?, "overdue":row.get::<_, u32>(2)?}),
                )
            },
        )?;
        let milestones = rows(
            &mut self.db.prepare_cached(&format!(
                "{WORKSET}
            SELECT issue->'$.milestone' FROM selected WHERE issue->>'$.milestone.id' IS NOT NULL
            GROUP BY issue->>'$.milestone.id' ORDER BY issue->>'$.milestone.title' COLLATE NOCASE"
            ))?,
            args,
            |row| row.get::<_, Value>(0),
        )?;
        let labels = rows(&mut self.db.prepare_cached(&format!("{WORKSET}
            SELECT DISTINCT a.value FROM selected JOIN json_each(issue,'$.labels') AS a ORDER BY 1 COLLATE NOCASE"))?,
            args, |row| Ok(json!(row.get::<_, String>(0)?)))?;
        let activity = rows(&mut self.db.prepare_cached(&format!("{WORKSET}, activity(week,opened,closed) AS (
            SELECT date(substr(issue->>'$.createdAt',1,10),'weekday 0','-6 days'),1,0 FROM selected WHERE issue->>'$.createdAt'>=?12
            UNION ALL SELECT date(substr(issue->>'$.closedAt',1,10),'weekday 0','-6 days'),0,1 FROM selected
            WHERE issue->>'$.state'='closed' AND issue->>'$.closedAt'>=?12)
            SELECT week,sum(opened),sum(closed) FROM activity WHERE week IS NOT NULL GROUP BY week"))?,
            params![scope, private, project_ids, filters.state, assignee_ids, milestone_ids, filters.label, q, reference, false, false, from],
            |row| Ok(json!({"week":row.get::<_, String>(0)?, "opened":row.get::<_, u32>(1)?, "closed":row.get::<_, u32>(2)?})))?;
        let median = self.db.prepare_cached(&format!("{WORKSET}, durations AS (
            SELECT julianday(issue->>'$.closedAt')-julianday(issue->>'$.createdAt') AS days FROM selected
            WHERE issue->>'$.state'='closed' AND issue->>'$.closedAt'>=?12),
            ranked AS (SELECT days,row_number() OVER (ORDER BY days) AS rank,count(*) OVER () AS n FROM durations)
            SELECT avg(days) FROM ranked WHERE rank IN ((n+1)/2,(n+2)/2)"))?.query_row(
            params![scope, private, project_ids, filters.state, assignee_ids, milestone_ids, filters.label, q, reference, false, false, from],
            |row| row.get::<_, Option<f64>>(0)).optional()?.flatten();
        Ok(
            json!({"counts":counts,"workload":workload,"labels":labels,"milestones":milestones,"activity":activity,"medianDays":median}),
        )
    }
}
