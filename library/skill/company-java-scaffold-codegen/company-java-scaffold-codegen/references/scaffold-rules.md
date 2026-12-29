# Company Java Scaffold Rules

## 1. Technology Profile

Use this profile unless the target repository proves otherwise:

- Spring Boot / Spring MVC.
- MyBatis XML mapper files.
- Company API annotations from `com.amugua.common.annotation`.
- Manual POJOs with getters/setters, not Lombok.
- Manual conversion via `XxxConvert`, not MapStruct.
- Manual business validation via `XxxVerify`, not Bean Validation as the primary mechanism.
- JUnit 4 tests, with a common TestNG/Spring base class in older modules.

Unknown or sample-insufficient areas:

- Transaction annotation policy: no `@Transactional` appears in the provided templates. For multi-table writes, inspect the repo or ask before adding it.
- Independent VO classes: not present. Prefer `Dto`.
- Fixed state-machine framework: not present. Put state checks in `Verify` and use enums.

## 2. File and Class Naming

| Kind | Package | Class Pattern | Example |
|---|---|---|---|
| Web entry | `com.amugua.<module>.biz` | `XxxBiz` | `CorpStorageBiz` |
| Service interface | `com.amugua.<module>.service` | `XxxService` | `CorpStorageService` |
| Service impl | `com.amugua.<module>.service.impl` | `XxxServiceImpl` | `CorpStorageServiceImpl` |
| Dao | `com.amugua.<module>.dao` | `XxxDao` | `CorpStorageDao` |
| Table object | `com.amugua.<module>.entity.atom` | `XxxAtom` | `CorpStorageAtom` |
| Simple object | `com.amugua.<module>.entity.simple` | `XxxSimpleAtom` | `CorpStorageSimpleAtom` |
| Query object | `com.amugua.<module>.entity.query` | `XxxQuery` | `CorpStorageQuery` |
| DTO | `com.amugua.<module>.entity.dto` | `XxxDto` | `CorpStorageDto` |
| Import DTO | `com.amugua.<module>.entity.dto` | `XxxImportDto` | `CorpStorageImportDto` |
| Converter | `com.amugua.<module>.service.convert` | `XxxConvert` | `CorpStorageConvert` |
| Validator | `com.amugua.<module>.service.verify` | `XxxVerify` | `CorpStorageVerify` |
| Cascade helper | `com.amugua.<module>.service.cascade` | `XxxCascade` | `CorpStorageCascade` |
| Test | same as Biz package in test source | `XxxBizTest` | `CorpStorageBizTest` |

Java fields use camelCase. DB columns use snake_case. Keep generated comments in Chinese when the entity field descriptions are Chinese.

## 3. Biz Endpoint Rules

Class pattern:

- `@Controller`
- `@RequestMapping("/<module>/<resource>")`
- `@ApiDeploy(bizType = BizType.BACK, annoDoc = true, desc = "<desc>业务", version = "1.0.0", sorts = {})`
- `private static final Logger LOGGER = LoggerFactory.getLogger(XxxBiz.class);`
- Field injection with `@Autowired`.

Method pattern:

- Always return `Result`.
- Always include `HttpServletRequest request, HttpServletResponse response`.
- Use `@ResponseBody`.
- Use `@ApiReturn`.
- Use `@ModelAttribute XxxQuery query` for form query objects.
- Use `@ModelAttribute XxxAtom atom` for simple form add/modify.
- Use `@ApiParam(..., position = ParamPosition.FORM, type = XxxDto.class) String dtoContent` for JSON-string DTO form payloads.

Standard paths:

- Detail Atom: `/get_by_id`
- Detail DTO: `/get_dto_by_id`
- List Atom: `/get_list`
- List DTO: `/get_dto_list`
- Page Atom: `/get_page`
- Page DTO: `/get_dto_page`
- Add Atom: `/add`, POST
- Modify Atom: `/modify`, POST
- Batch modify: `/modify_by_query`, POST
- Add DTO: `/add_dto`, POST
- Modify DTO: `/modify_dto`, POST
- Remove: `/remove`, POST, usually calls logical delete
- Remove by query: `/remove_by_query`, POST
- Batch save: `/batch_save`, POST
- Import: `/import_<resource>`, POST
- Export count: `/total_count`
- Export page: `/export_<resource>`

Auth and tenant handling:

```java
Long entId = Auths.getEntId(request);
if (entId == null) {
    throw BusinessException.getWarn(ExceptionConstant.INVALD_PARA, "entId|商户编号");
}
query.setEntId(entId);
atom.setEntId(entId);
```

Catch block pattern:

```java
} catch (BusinessException e) {
    response.setStatus(HttpStatus.SC_ACCEPTED); // common for writes
    return Result.getFailResult(e);
} catch (Exception e) {
    response.setStatus(HttpStatus.SC_ACCEPTED); // common for writes
    LogUtil.error(LOGGER, e, e.getMessage());
    return Result.getFailResult(WebMessageConstant.OP_FAILURE, "请稍后重试或联系管理员");
}
```

Read-only methods sometimes omit `response.setStatus(HttpStatus.SC_ACCEPTED)` in catches; match nearby code.

## 4. Service Rules

Add `@NttpModule("<module>")` to the interface.

Method names:

- `getAtomById(Long entId, <PkType> pk)`
- `getCtrlDtoById(Long entId, <PkType> pk, XxxQuery query)`
- `getDtoById(Long entId, <PkType> pk)`
- `getAtomBy<Field>(Long entId, <Type> field)` for unique keys
- `getCount(XxxQuery query)`
- `get<Field>sByQuery(XxxQuery query)` for field projection
- `getXxxSimpleAtomList(XxxQuery query)` when SimpleAtom exists
- `getAtomList(XxxQuery query)`
- `getDtoList(XxxQuery query)`
- `getAtomPage(XxxQuery query)`
- `getDtoPage(XxxQuery query)`
- `addAtom(XxxAtom atom)`
- `addDto(XxxDto dto, Boolean verify, Boolean cascade)`
- `modifyAtom(XxxAtom atom)`
- `modifyDto(XxxDto dto, Boolean verify, Boolean cascade)`
- `modifyAtomByQuery(XxxAtom atom, XxxQuery query)`
- `removeById(Long entId, <PkType> pk)`
- `removeByQuery(XxxQuery query)`
- `removeByIdLogic(Long entId, <PkType> pk)`
- `removeByQueryLogic(XxxQuery query)`
- `checkImportDatas(Long entId, List<XxxImportDto> importList)`
- `batchAddAtoms(Long entId, List<XxxAtom> atoms, Boolean verifyEnabled)`
- `batchReplaceAtoms(Long entId, List<XxxAtom> atoms, Boolean verifyEnabled)`

All business methods should declare `throws BusinessException`.

## 5. ServiceImpl Flow Rules

Class annotation:

```java
@Service("xxxService")
public class XxxServiceImpl implements XxxService {
}
```

Inject:

- `XxxDao`
- `XxxVerify`
- `XxxConvert`
- `XxxCascade`

Detail flow:

1. Check `entId` and primary key.
2. Create `XxxQuery`, set `entId` and primary key.
3. Return `dao.findById(query)`.

DTO detail flow:

1. Reuse `getAtomById`.
2. Return null when Atom is null.
3. Convert through `convert.convertToDto(entId, atom, query)`.

List/page flow:

1. Check `query.getEntId()`.
2. Atom list uses `dao.findList(query)`.
3. DTO list converts Atom list through `convertToDtos`.
4. Atom page creates `PaginationResult<XxxAtom>`, sets results and pagination.
5. DTO page reuses Atom page and converts results.

Add flow:

1. Check `atom.getEntId()`.
2. `atom = verify.checkAddData(atom)`.
3. `atom = convert.convertToAtom(atom.getEntId(), atom)`.
4. `dao.insert(atom)`.
5. `cascade.addCascade(atom)`.
6. Return Atom.

Modify flow:

1. Check `atom.getEntId()`.
2. Fetch old Atom using primary key.
3. `atom = verify.checkModifyData(oldAtom, atom)`.
4. `atom = convert.convertToAtom(atom.getEntId(), atom)`.
5. `dao.update(atom)`.
6. `cascade.modifyCascade(oldAtom, atom)`.
7. Return old Atom in scaffold style.

Logical delete flow:

1. Check `entId` and primary key.
2. Fetch old Atom.
3. If null, return.
4. `verify.checkLogicRemoveData(atom)`.
5. `atom.setDeleted(true)`.
6. `dao.update(atom)`.
7. `cascade.logicRemoveCascade(atom)`.

Batch replace flow:

1. Return `Lists.newArrayList()` when input is empty.
2. Check each Atom has `entId`.
3. If `verifyEnabled == true`, call `verify.checkBatchData`.
4. Convert all Atoms.
5. Build `BatchInsertTask batchInsertTask = new BatchInsertTask(XxxAtom.class)`.
6. `batchInsertTask.setEntities(atoms)`.
7. `dao.batchReplace(batchInsertTask)`.
8. `cascade.batchCascade(atoms)`.

## 6. Atom, Query, DTO, ImportDto Rules

Atom:

- Implements `Serializable`.
- Has `@ApiModel(description = "<desc>")`.
- Has `@ResultMapResolver(tableName = "<table>", mapId = "XxxAtomMap")`.
- Uses `@ApiModelProperty` on fields.
- Uses `@Result(column = "...", jdbcType = JdbcType.XXX)` on getters.
- Does not use Lombok.
- Date fields use `@JsonSerialize`, `@DateTimeFormat`, and `@JsonDeserialize`.

Query:

- Extends `Pagination`.
- Has `@ApiModel(description = "<desc>查询对象")`.
- Constructor calls `this.setPkey("<pk_column>")`.
- Contains exact fields, IN fields (`xxxs`), NOT IN fields (`notInXxxs`), LIKE fields (`xxxLike`), range fields (`startXxx`, `endXxx`), null flags, and conversion switches (`xxxConverEnabled`) as needed.

DTO:

- Implements `Serializable`.
- Contains `private XxxAtom atom;`.
- Contains enum description fields such as `statusDesc`.
- Contains associated display fields such as names, codes, URLs, and nested Atom lists.

ImportDto:

- Extends `ExcelImport`.
- Annotated `@ApiModel(description = "<desc>", parent = ExcelImport.class)`.
- Contains raw fields, enum desc fields, associated display fields, and inherits `errorMessage` / `success` behavior from import flow.

## 7. Convert Rules

Class:

```java
@Component
public class XxxConvert {
}
```

Method names:

- `convertToDto(Long entId, XxxAtom atom, XxxQuery query)`
- `convertToDtos(Long entId, List<XxxAtom> atoms, XxxQuery query)`
- `convertToAtom(Long entId, XxxAtom atom)`
- `convertToAtoms(Long entId, List<XxxAtom> atoms)`
- `convertImportDtoToAtoms(Long entId, List<XxxImportDto> importDtos)`
- `dealDefault(XxxAtom atom)`
- `convertEnums(XxxAtom atom, XxxDto dto)`
- `convertSpecials(XxxAtom atom, XxxDto dto)`
- `get<Field>Map(Long entId, List<XxxAtom> atoms)`

Conversion rules:

- Return `Lists.newArrayList()` for empty input lists.
- Use `dto.setAtom(atom)` first.
- Convert enum codes to desc via `XxxEnum.fromCode(code).getDesc()`.
- Convert import desc to codes via `XxxEnum.fromDesc(desc).getCode()`.
- Use query switches: execute conversion unless `Objects.equals(query.get<Field>ConverEnabled(), false)`.
- Batch collect keys with `CollectFunc.curry(atoms).toSet(...)` or `.toList(...)`.
- Convert associated lists into `Map<Key, List<RefAtom>>` with `CollectFunc.curry(refAtoms).group(...)` where local style supports it.
- Avoid per-row remote/service calls.
- Generate IDs using `IdWorkerUtil.getDateId()` when the primary key is null, and set create date from the second value when this matches existing modules.
- Put default values in `dealDefault`.

## 8. Verify Rules

Class:

```java
@Component
public class XxxVerify {
}
```

Method names:

- `checkBase`
- `checkAddData`
- `checkAddDtoData`
- `checkModifyData`
- `checkModifyDtoData`
- `checkBatchModifyData`
- `checkRemoveData`
- `checkBatchRemoveData`
- `checkLogicRemoveData`
- `checkBatchLogicRemoveData`
- `checkBatchData`
- `checkImportDatasVerify`
- `checkEnums`
- `checkSpecials`

Business exception styles:

```java
throw BusinessException.getWarn(ExceptionConstant.ENTITY_NULL, "<desc>对象不能空");
throw BusinessException.getWarn(ExceptionConstant.INVALD_PARA, "entId|商户编号");
throw BusinessException.getWarn(ExceptionConstant.UNIQUE_ERROR, "<fieldDesc>已经存在");
throw BusinessException.getWarn(ExceptionConstant.INTERFACE_CALL_ERROR, "请检查入参");
```

Unique checks:

- Add: if unique field is not blank, fetch existing Atom; if not null, throw `UNIQUE_ERROR`.
- Modify: fetch existing Atom; if exists and primary key differs, throw `UNIQUE_ERROR`.

Import checks:

- Empty list throws `ENTITY_NULL`.
- Build maps for referenced fields before the loop.
- In each row, accumulate `StringBuilder errorBuilder`.
- Convert enums with try/catch and append `"|<fieldDesc> 转换错误"`.
- Set `importDto.setErrorMessage(errorBuilder.toString())`.
- Set `importDto.setSuccess(errorBuilder.length() == 0)`.

## 9. Cascade Rules

Generate `XxxCascade` even when methods are initially empty if the scaffold creates it.

Methods:

- `addCascade(XxxAtom atom)`
- `addDtoCascade(XxxDto dto)`
- `modifyCascade(XxxAtom oldAtom, XxxAtom atom)`
- `modifyDtoCascade(XxxAtom oldAtom, XxxDto dto)`
- `batchModifyCascade(XxxAtom atom, XxxQuery query)`
- `batchCascade(List<XxxAtom> atoms)`
- `removeCascade(XxxAtom atom)`
- `batchRemoveCascade(XxxQuery query)`
- `logicRemoveCascade(XxxAtom atom)`
- `batchLogicRemoveCascade(XxxQuery query)`

Put write-after-write side effects here instead of in `Biz`.

## 10. Mapper XML Rules

Use MyBatis XML with namespace `com.amugua.<module>.dao.XxxDao`.

Keep scaffold variables where generated:

- `${table_sname}`
- `snames`
- `snames4insert`
- `snames4update`
- `snames4batchUpdate`
- `s_l_name_map`
- `s_l_name_insert_map`
- `s_l_name_update_map`

Required SQL blocks:

- `<sql id="whereQuery">`
- `<sql id="whereUpdate">` when batch update/delete needs it.
- `<insert id="insert">`
- `<insert id="batchReplace">`
- `<select id="findCount">`
- `<select id="findList">`
- `<select id="findById">`
- `<select id="findByUnique">` when unique keys exist.
- `<update id="update">`
- `<update id="batchUpdate">`
- `<delete id="delete">`

Condition patterns:

- String equality: `field != null and field != ''`.
- Numeric/Boolean/Date equality: `field != null`.
- IN list: `fields != null and fields.size() != 0` plus `<foreach>`.
- NOT IN list: `notInFields != null` plus `<foreach>`.
- LIKE: `fieldLike != null and fieldLike != ''` and `like concat('%', #{fieldLike}, '%')`.
- Range: `startField != null` and `endField != null`.
- Ordering: match scaffold `order by ${orderBy}`, but validate user-facing sort input before assigning `orderBy`.

## 11. Test Rules

Use the existing common test base when present. Typical class annotations:

```java
@AutoConfigureWebClient(registerRestTemplate = true)
@SpringBootTest(classes = Application.class, webEnvironment = WebEnvironment.DEFINED_PORT)
@EnableAutoConfiguration(exclude = { DataSourceAutoConfiguration.class,
                                     MongoDataAutoConfiguration.class,
                                     MongoAutoConfiguration.class })
public class XxxBizTest extends AbstractCommonTest {
}
```

Test with `basePostForEntity(obj, Class, url)`.

Cover:

- Cleanup before test.
- Add.
- Modify.
- Unique conflict.
- Detail Atom.
- Detail DTO.
- Atom list.
- DTO list.
- Atom page.
- DTO page.
- Remove.
- Query after remove returns blank.

