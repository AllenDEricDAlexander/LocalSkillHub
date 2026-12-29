# Flowet configuration output contract

Use this reference when producing or reviewing a complete Flowet configuration package.

## Deliverable order

1. Contract gaps and assumptions that materially affect the result.
2. Global-variable table: code, placeholder/example value, requiredness, consumers, and secret classification.
3. Ordered stream with branch behavior.
4. Field mapping matrix: sender path, receiver path, type conversion, emission rule, and evidence.
5. One section per step containing metadata, `configJson`, and `dataConvertJson`.
6. Branch truth table and static validation summary.
7. Unresolved items and the exact information needed to close them.

## Step metadata

State these even when the UI stores them outside `configJson`:

```text
name: semantic step label
stepName: unique context identifier
method: HTTP method
resendPath: complete base URL/path expected by the runtime
position: before or after
status: enabled value
sort: execution order
```

## configJson skeleton

Adapt keys to the real SDK; do not add unsupported keys.

```json
{
  "sdkName": "${sdkName}",
  "stepName": "semanticStepName",
  "subPath": "/documented/path",
  "client_id": "${client_id}",
  "client_secret": "${client_secret}",
  "username": "${username}",
  "accountId": "${accountId}",
  "x_acgw_identity": "${x_acgw_identity}",
  "resFormat": "json",
  "resendEnabled": "<#if documentedCondition>true<#else>false</#if>"
}
```

## Condition patterns

Initial source eligibility:

```ftl
<#if root.status?? && root.status == 1 && root.code?? && root.code?has_content>true<#else>false</#if>
```

Found versus not found, using the receiver's actual rows path:

```ftl
<#if queryStep?? && queryStep.status?? && queryStep.status == true && queryStep.data?? && queryStep.data.rows?? && queryStep.data.rows?size gt 0>true<#else>false</#if>
```

Immediate previous-step success, when `status` is a documented Boolean:

```ftl
<#if previousStep?? && previousStep.status?? && previousStep.status == true>true<#else>false</#if>
```

Actual item processing, when the receiver documents a result collection:

```ftl
<#if previousStep?? && previousStep.data?? && previousStep.data.result?? && previousStep.data.result?size gt 0>true<#else>false</#if>
```

Do not copy these patterns without matching paths and types to the actual response.

## Conditional optional fields

Optional scalar:

```ftl
<#assign hasTaxNo = root.taxNo?? && root.taxNo?has_content>
{
  "required": "${root.required?json_string}"<#if hasTaxNo>,
  "tx_register_no": "${root.taxNo?json_string}"</#if>
}
```

Optional entry whose two children are required together:

```ftl
<#assign hasBank = root.accountName?? && root.accountName?has_content && root.accountNo?? && root.accountNo?has_content>
{
  "required": "${root.required?json_string}"<#if hasBank>,
  "entry_bank": [
    {
      "accountname": "${root.accountName?json_string}",
      "bankaccount": "${root.accountNo?json_string}"
    }
  ]</#if>
}
```

If the target requires additional nested children such as bank code or currency, either map them or omit the entire optional entry and report the gap.

## dataConvertJson ID selection

Prefer a documented ID from the nearest successful response:

```json
{
  "data": {
    "id": [
      "${(previousStep.data.result[0].id?string)?json_string}"
    ]
  }
}
```

Do not assume `result[0].id`, `rows[0].id`, `masterid`, or `id` interchangeably. Use the receiver's actual contract.

## Branch review matrix

For each step, record expected `resendEnabled` under at least these scenarios:

| Scenario | Query | Add branch | Existing-record branch | Later steps |
|---|---:|---:|---:|---:|
| Source ineligible | false | false | false | false |
| Query failed | true | false | false | false |
| Not found, add succeeded | true | true | false | follows add response |
| Found, rollback succeeded | true | false | true | follows rollback response |
| Prerequisite business failure | as reached | as reached | as reached | false |

Adapt the row names to the requested workflow. The goal is to prove branch exclusivity and prerequisite propagation, not to force this exact table.

## Static validation checklist

- Render each template with representative source and previous-response objects.
- Parse the rendered output as JSON.
- Verify absent optional fields are omitted rather than emitted as empty strings.
- Verify quoted versus numeric IDs match the target examples/types.
- Verify every FreeMarker collection comparison uses `gt`/`lt` forms where needed.
- Verify each previous-step reference has a corresponding earlier `stepName` in the same stream.
- Verify all unresolved source fields are stated; never map a rate, name, code, or extension merely because it looks similar.
