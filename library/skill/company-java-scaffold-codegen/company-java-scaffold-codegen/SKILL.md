---
name: company-java-scaffold-codegen
description: "Use when generating, modifying, or reviewing Java business modules,just module named financeBE, that must follow the company's scaffold conventions: Spring MVC Biz classes, Service/ServiceImpl, Dao with MyBatis XML, Atom/Query/Dto/ImportDto objects, Convert/Verify/Cascade helpers, CRUD/import/export endpoints, and tests based on the provided com.amugua templates."
---

# Company Java Scaffold Codegen

## Purpose

Generate Java code that follows the company scaffold style extracted from the `CorpStorage` templates. Prefer these conventions over generic Spring Boot, REST, Lombok, MyBatis-Plus, or JPA patterns unless the existing repository clearly uses a newer local style.

This skill is for code generation and review of scaffolded business modules. It is not a business-domain explanation skill.

## First Steps

1. Read the user's request and identify whether they need a full module or a partial change.
2. Inspect the target repository before generating code. Follow existing package roots and nearby modules.
3. Confirm or infer the core names: module root package, entity name, table name, primary key, API path, unique keys, logical-delete field, import/export need, and whether `SimpleAtom` exists.
4. Use the standard layer order: `Biz -> Service -> ServiceImpl -> Verify/Convert/Cascade/Dao -> XML`.
5. Keep generated code consistent with the scaffold, including company annotations and exception/result wrappers.

When more detail is needed, read:

- `references/scaffold-rules.md` for naming, layering, endpoint, validation, conversion, mapper, and test rules.
- `references/code-templates.md` for compact templates that can be adapted into code.

## Architecture Rules

Use the `com.amugua.<module>` package root pattern.

Standard packages:

- `biz`: Spring MVC entry classes named `XxxBiz`.
- `service`: service interfaces named `XxxService`.
- `service.impl`: implementations named `XxxServiceImpl`.
- `dao`: MyBatis mapper interfaces named `XxxDao`.
- `entity.atom`: table objects named `XxxAtom`.
- `entity.simple`: optional simplified table objects named `XxxSimpleAtom`.
- `entity.query`: query objects named `XxxQuery`.
- `entity.dto`: `XxxDto` and `XxxImportDto`.
- `service.convert`: conversion helpers named `XxxConvert`.
- `service.verify`: validation helpers named `XxxVerify`.
- `service.cascade`: cascade helpers named `XxxCascade`.
- `enums`: enum classes used by `@ApiModelProperty(sourceEnum = XxxEnum.class)`.

Do not skip layers. Do not let `Biz` call `Dao`. Do not put business validation, object conversion, SQL, or cascade writes in `Biz`.

## Required Company APIs

Prefer these APIs when they exist in the repo:

- Web result: `com.amugua.common.result.Result`
- Pagination: `com.amugua.common.page.Pagination` and `PaginationResult`
- Exception: `com.amugua.common.exception.BusinessException`
- Error constants: `ExceptionConstant`, `WebMessageConstant`
- Auth context: `Auths.getEntId(request)`
- API docs: `@ApiDeploy`, `@ApiReturn`, `@ApiParam`, `@ApiModel`, `@ApiModelProperty`
- Service export: `@NttpModule("<module>")`
- MyBatis table routing: `@RuleTable("<table>")`
- Result map generation: `@ResultMapResolver`
- JSON: `JsonBuilder`
- Logging: `com.amugua.log.factory.LoggerFactory` and `LogUtil.error`
- IDs/default dates: `IdWorkerUtil.getDateId()`
- Batch DB tasks: `BatchInsertTask`, `BatchUpdateTask`
- Collection helpers: `Lists`, `Maps`, `CollectFunc.curry(...)`

If any API is absent, follow the nearest existing project convention and note the substitution.

## Generation Checklist

Before writing code:

- Determine package root, entity class prefix, table name, primary key, unique keys, API path, and whether import/export is required.
- Search nearby modules for exact endpoint naming and XML style.
- Preserve existing generated naming quirks when they are part of the scaffold, such as `xxxConverEnabled`.

After writing code:

- `Biz` only handles request parameters, auth context, result wrapping, and exception handling.
- `Service` returns domain objects, never `Result`.
- `ServiceImpl` performs key-field checks and orchestrates `Verify`, `Convert`, `Dao`, and `Cascade`.
- Write operations validate `entId`.
- Query/list/page methods set or require `entId`.
- DTOs are built through `Convert`, not manually in `Biz`.
- MyBatis XML has `whereQuery`, `findList`, `findById`, `findByUnique`, `insert`, `update`, `batchReplace`, `batchUpdate`, and `delete` where applicable.
- Logical delete uses the module's delete flag, commonly `deleted`.
- Exceptions use `BusinessException.getWarn(...)`.
- Unknown exceptions are logged with `LogUtil.error(LOGGER, e, e.getMessage())`.
- Tests cover add, modify, unique conflict, detail, list, page, delete, and post-delete empty query when feasible.

## Key Anti-Patterns

Do not:

- Replace scaffold `@Controller + @ResponseBody` with `@RestController` unless the repo already did so.
- Do not introduce Lombok by default.
- Do not introduce MyBatis-Plus, JPA, MapStruct, or standard Swagger annotations by default.
- Return Entity/Atom directly from a complex display endpoint when a `Dto` path exists.
- Return `Result` from `Service`.
- Throw raw `RuntimeException` for business validation.
- Hard-code status meanings when an enum exists.
- Query related objects one row at a time inside a conversion loop.
- Change scaffold names like `Atom`, `Dto`, `Query`, `Biz`, `Dao`, `ConverEnabled`.
- Omit `Auths.getEntId(request)` and `entId` assignment on tenant-scoped endpoints.

