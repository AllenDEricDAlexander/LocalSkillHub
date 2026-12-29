// Orthotropic triangle membrane and signed dihedral elasticity, SI units.
// The Python integrator owns inertia, external loads, contact and line search.
// No world target positions or body axes appear in this kernel.
#include <pybind11/pybind11.h>
#include <pybind11/numpy.h>
#include <Eigen/Core>
#include <Eigen/Geometry>
#include <array>
#include <vector>
#include <algorithm>
#include <cmath>
#include <stdexcept>
#include <limits>
#ifdef USE_ACCELERATE
#include <Accelerate/Accelerate.h>
#else
#include <Eigen/SparseCholesky>
#endif
namespace py=pybind11;
using V=Eigen::Vector3d;
using M=Eigen::Matrix3d;
using Mat=Eigen::Matrix<double,Eigen::Dynamic,3,Eigen::RowMajor>;
template<class T> using Array=py::array_t<T,py::array::c_style|py::array::forcecast>;
using D=Array<double>;using I=Array<int>;
constexpr double kPi=3.14159265358979323846;
static void require(bool valid,const char* why){if(!valid) throw std::invalid_argument(why);}
static void shape(const py::array &a,int n,int w){
    require(a.ndim()==2 && (n<0||a.shape(0)==n) && a.shape(1)==w,"bad kernel dimensions");
}
struct Value {double energy,force,tangent;};
// Integrate a piecewise linear force per metre versus engineering strain or
// shear angle. Beyond the last knot the slope continues, with range checks
// and reporting performed independently by the caller.
struct Curve {
    struct Node {double strain,force,stiff,energy;};
    std::vector<Node> nodes;
    Curve(D a) {
        shape(a,-1,2);require(a.shape(0)>1,"empty material curve");
        auto t=a.unchecked<2>();double e=0.;
        require(t(0,0)==0.&&t(0,1)==0.,"expected stress-free origin");
        for(int i=1;i<a.shape(0);i++){
            double dx=t(i,0)-t(i-1,0),df=t(i,1)-t(i-1,1);
            require(dx>0&&df>=0&&std::isfinite(dx)&&std::isfinite(df),"curve must be finite and monotone");
            nodes.push_back({t(i-1,0),t(i-1,1),df/dx,e});
            e+=.5*dx*(t(i-1,1)+t(i,1));
        }
    }
    Value eval(double x) const {
        int k=0;
        while(k+1<int(nodes.size())&&x>nodes[k+1].strain)k++;
        const auto &p=nodes[k];double t=x-p.strain;
        return {p.energy+t*(p.force+.5*t*p.stiff),p.force+t*p.stiff,p.stiff};
    }
};
// Optional hyperelastic knit in the two engineering strains and shear.
// Weft/warp interaction is a function of their sum, not of surface area.
// No coefficient defaults to a fitted garment-specific constant here.
struct Coupling{
    double z[15]={};
    Value axis(double x,int i) const {
        if(i==2){
            double q=z[12]+z[13]*x*x;
            return {.25*(z[12]+q)*x*x,q*x,z[12]+3*z[13]*x*x};
        }
        const double* p=z+1+4*i;
        const double linear=i==0?z[0]:z[14];
        if(x>=0.)return {x*x*(.5*linear+p[0]*x/3.),x*(linear+p[0]*x),linear+2.*p[0]*x};
        double e=-x,d=z[9],a=std::expm1(-e/d);
        return {e*e*(.5*p[1]+p[2]*e/3.)+p[3]*(e+d*a),
                -e*(p[1]+p[2]*e)+p[3]*a,p[1]+2*p[2]*e+p[3]*(1.+a)/d};
    }
    Value cross(double t)const{
        double a=t>0.?z[11]*t*t:0.;
        return {(.5*z[10]+.25*a)*t*t,t*(z[10]+a),z[10]+3.*a};
    }
};
// Optional tensile branch fitted to one paired loading/release experiment.
// q = (max(e,0)/end)^p, dw = (dq - w |dq|)/tau. State is read-only
// during the nonlinear solve; each trial uses the same accepted (e0,w0).
struct AxisCycle {
    double end,p,tau,a,b,c,A;
    double coordinate(double e)const{return std::pow(std::max(0.,e)/end,p);}
    Value eval(double e, double e0, double w0, double& trial, const Curve& compression)const{
        double q=coordinate(e),q0=coordinate(e0);
        const double dq=q-q0, s=(dq>0.)-(dq<0.);
        const double qdrop=-std::expm1(-std::abs(dq)/tau);
        trial=w0+(s-w0)*qdrop;
        // Crossing zero freezes the internal variable in compression. The
        // first slope of the neutral curve controls the compressive branch.
        if(e<0.)return compression.eval(e);
        const double u=e/end,u2=u*u;
        const double dp=p*std::pow(u,p-1.),ddp=p*(p-1.)*std::pow(u,p-2.);
        // Antiderivative of 1+w along the *trial* branch, shifted to zero
        // at e=0. It is an incremental potential, not recoverable energy.
        const double I=(1.+s)*dq+(w0-s)*s*tau*qdrop+(1.+w0)*tau*(-std::expm1(-q0/tau));
        const double E=end*(.5*a*u2+b*u2*u/3.+c*u2*u2*u/5.+A*I);
        const double N=a*u+b*u2+c*u2*u2+A*dp*(1.+trial);
        const double K=(a+2.*b*u+4.*c*u*u2+A*(ddp*(1.+trial)+dp*dp*(1.-s*trial)/tau))/end;
        if(!std::isfinite(E)||!std::isfinite(N)||!std::isfinite(K))
            throw std::domain_error("unresolved cyclic strain");
        return {E,N,K};
    }
};
struct HistoryNode {
    std::array<double,2> accepted{},trial{};
};
struct Block{int row;M value;};
// Lower-triangular block-compressed columns. Most entries belong to the
// time-invariant elastic stencil. Nonlocal contacts may change that pattern.
class Blocks {
    int n;
    std::vector<std::vector<Block>> a;
    std::vector<int> base;
    std::vector<long> colptr;
    std::vector<int> indices;
    std::vector<double> numeric;
#ifdef USE_ACCELERATE
    SparseOpaqueSymbolicFactorization symbolic{};
    bool buffered=false;
    std::vector<int> lastids;
    std::vector<long> lastcol;
#else
    Eigen::SimplicialLDLT<Eigen::SparseMatrix<double>> factor;
#endif
public:
    explicit Blocks(int n0):n(n0),a(n0),base(n0),colptr(n0+1) {
        for(int i=0;i<n;i++){a[i].reserve(14);a[i].push_back({i,M::Zero()});}
    }
    Blocks(const Blocks&)=delete;
    ~Blocks(){
#ifdef USE_ACCELERATE
        if(buffered)SparseCleanup(symbolic);
#endif
    }
    int slot(int i,int j){
        auto &v=a[j];
        for(size_t k=0;k<v.size();k++)if(v[k].row==i)return (int)k;
        v.push_back({i,M::Zero()});return (int)v.size()-1;
    }
    void freeze(){for(int i=0;i<n;i++)base[i]=int(a[i].size());}
    void clear(){
        for(int i=0;i<n;i++){a[i].resize(base[i]);for(auto &v:a[i])v.value.setZero();}
    }
    M& at(int j,int k){return a[j][k].value;}
    D solve(D rhs,D diag,I columns,I rows,D values,I fixed){
        shape(rhs,n,3);require(diag.size()==n&&fixed.size()==n,"incorrect inertia or boundary size");
        require(columns.ndim()==1 && rows.ndim()==1 && values.ndim()==1 && rows.size()==values.size(),"invalid contact data");
        const int *pc=columns.data(),*ir=rows.data(),*pin=fixed.data();const double *v=values.data();
        if(columns.size()){
            require(columns.size()>=3*n+1&&pc[0]==0,"sparse tangent dimensions");
            for(int j=0;j<3*n;j++){
                require(pc[j]>=0 && pc[j+1]>=pc[j] && pc[j+1]<=values.size(),"invalid contact offset");
                for(int k=pc[j];k<pc[j+1];k++){
                    int i=ir[k];
                    if(i<0||i>=3*n||i/3<j/3||v[k]==0.) continue;
                    int l=slot(i/3,j/3);
                    at(j/3,l)(i%3,j%3)+=v[k];
                }
            }
        }
        D out({n,3});
        Eigen::Map<Mat> sol(out.mutable_data(),n,3);sol=Eigen::Map<const Mat>(rhs.data(),n,3);
        int count=0;
        for(int j=0;j<n;j++){
            colptr[j]=count;count+=int(a[j].size());
            a[j][0].value.diagonal().array()+=diag.data()[j];
            if(pin[j])sol.row(j).setZero();
        }
        colptr[n]=count;
        indices.resize(count);numeric.resize(count*9);
        for(int j=0;j<n;j++){
            int k=int(colptr[j]);
            for(const auto &b:a[j]){
                const int i=b.row;
                int u=k++;
                while(u>colptr[j] && indices[u-1]>i){
                    indices[u]=indices[u-1];
                    Eigen::Map<M>(numeric.data()+9*u)=Eigen::Map<M>(numeric.data()+9*(u-1));
                    --u;
                }
                indices[u]=i;
                Eigen::Map<M> block(numeric.data()+9*u);
                if(pin[i]||pin[j]){
                    block.setZero();if(i==j)block.setIdentity();
                }else block=b.value;
            }
        }
#ifdef USE_ACCELERATE
        SparseMatrix_Double H{};
        auto &s=H.structure;
        s.rowCount=n;s.columnCount=n;s.columnStarts=colptr.data();s.rowIndices=indices.data();
        s.attributes.kind=SparseSymmetric;s.attributes.triangle=SparseLowerTriangle;
        s.blockSize=3;H.data=numeric.data();
        if(!buffered||indices!=lastids||colptr!=lastcol){
            if(buffered){SparseCleanup(symbolic);buffered=false;}
            lastids=indices;lastcol=colptr;
            // Symbolic factors retain their own stable pattern storage.
            auto pattern=s;pattern.rowIndices=lastids.data();pattern.columnStarts=lastcol.data();
            symbolic=SparseFactor(SparseFactorizationCholesky,pattern);
            if(symbolic.status!=SparseStatusOK)throw std::runtime_error("sparse symbolic factorization failed");
            buffered=true;
        }
        auto fact=SparseFactor(symbolic,H);
        if(fact.status!=SparseStatusOK){SparseCleanup(fact);throw std::runtime_error("non-positive tangent matrix");}
        DenseVector_Double b{3*n,out.mutable_data()};
        SparseSolve(fact,b);
        SparseCleanup(fact);
#else
        std::vector<Eigen::Triplet<double>> t;
        t.reserve(numeric.size());
        for(int j=0;j<n;j++)for(int k=(int)colptr[j];k<(int)colptr[j+1];k++)
            for(int q=0;q<3;q++)for(int w=0;w<3;w++)
                t.emplace_back(3*indices[k]+w,3*j+q,numeric[9*k+3*q+w]);
        Eigen::SparseMatrix<double> H(3*n,3*n);
        H.setFromTriplets(t.begin(),t.end());factor.compute(H);
        if(factor.info()!=Eigen::Success)throw std::runtime_error("factorization failed");
        Eigen::Map<Eigen::VectorXd> b(out.mutable_data(),3*n);
        b=factor.solve(b).eval();
#endif
        if(!sol.allFinite())throw std::runtime_error("nonfinite Newton update");
        return out;
    }
};
template<int K> struct Term {
    int v[K],slots[K][K];
    void bind(Blocks& m,int n,const int* ids){
        for(int i=0;i<K;i++){
            v[i]=ids[i];
            require(v[i]>=0 && v[i]<n,"index outside surface");
            for(int j=0;j<i;j++)require(v[j]!=v[i],"repeated element vertex");
        }
        for(int i=0;i<K;i++)for(int j=0;j<K;j++)
            slots[i][j]=v[i]>=v[j]?m.slot(v[i],v[j]):-1;
    }
    void rank(Blocks &m,const V* J,double k)const{
        for(int i=0;i<K;i++)for(int j=0;j<K;j++)if(slots[i][j]>=0)
            m.at(v[j],slots[i][j]).noalias()+=k*J[i]*J[j].transpose();
    }
};
struct Triangle:Term<3>{
    double ax[3],ay[3],area;
    int material;
    std::array<double,3> prev{};
};
struct Hinge:Term<4>{
    double rest,k,prev=0.,delta=0.,rate=0.,moment=0.;
    V J[4];
};
// A face couples the jumps of its three sides. A single mixed element adds
// k*theta_a*theta_b to energy and k*(Ja^T Jb + Jb^T Ja) to the GN tangent.
struct MixedBend {
    int a,b,slots[4][4];
    double k;
    void bind(Blocks& H,const Hinge& A,const Hinge& B){
        for(int i=0;i<4;i++)for(int j=0;j<4;j++){
            int p=A.v[i],q=B.v[j];
            slots[i][j]=H.slot(std::max(p,q),std::min(p,q));
        }
    }
    void add(Blocks& H,const Hinge& A,const Hinge& B,double s)const{
        for(int i=0;i<4;i++)for(int j=0;j<4;j++){
            int p=A.v[i],q=B.v[j];
            M &r=H.at(std::min(p,q),slots[i][j]);
            if(p>=q)r.noalias()+=s*A.J[i]*B.J[j].transpose();
            if(p<=q)r.noalias()+=s*B.J[j]*A.J[i].transpose();
        }
    }
};
struct Link:Term<2>{double rest,k,compression,prev=0.;};
class Model{
    int n;
    Blocks H;
    std::vector<Curve> curves;
    std::vector<Coupling> laws2;
    std::vector<AxisCycle> loops;
    std::vector<HistoryNode> history;
    std::vector<Triangle> tris;
    std::vector<Hinge> hinges;
    std::vector<MixedBend> mixed_bending;
    std::vector<Link> links;
    bool can_solve=false;
public:
    Model(int count,I F,D A, I B,D bending, I L,D axial,py::list laws,D coupling,I cross,D weights):
        n(count),H(count){
        require(n>0&&n<2000000,"bad mesh size");
        shape(F,-1,3);shape(A,F.shape(0),8);shape(B,-1,4);shape(bending,B.shape(0),2);
        shape(L,-1,2);shape(axial,L.shape(0),3);
        for(auto c:laws)curves.emplace_back(c.cast<D>());
        shape(coupling,int(laws.size()/3),15);
        for(int z=0;z<coupling.shape(0);z++){
            Coupling r;
            std::copy(coupling.data()+15*z,coupling.data()+15*z+15,r.z);
            require(r.z[0]==0.||r.z[9]>0.,"invalid coupled energy");
            laws2.push_back(r);
        }
        for(int f=0;f<F.shape(0);f++){
            Triangle t;t.bind(H,n,F.data()+3*f);auto b=A.data()+8*f;
            for(int j=0;j<3;j++){t.ax[j]=b[j];t.ay[j]=b[j+3];}
            t.area=b[6];t.material=3*int(b[7]);
            require(t.area>0&&t.material>=0&&t.material+2<(int)curves.size(),"triangle parameters");
            tris.push_back(t);
        }
        for(int j=0;j<B.shape(0);j++){
            Hinge h;h.bind(H,n,B.data()+4*j);h.k=bending.data()[2*j];h.rest=bending.data()[2*j+1];
            require(h.k>=0,"negative bending stiffness");hinges.push_back(h);
        }
        shape(cross,-1,2);
        require(weights.size()==cross.shape(0),"incomplete mixed curvature");
        for(int z=0;z<cross.shape(0);z++){
            MixedBend pair;
            pair.a=cross.data()[2*z];pair.b=cross.data()[2*z+1];pair.k=weights.data()[z];
            require(pair.a>=0 && pair.b>pair.a && pair.b<int(hinges.size()) &&
                    std::isfinite(pair.k),"invalid mixed bending stencil");
            pair.bind(H,hinges[pair.a],hinges[pair.b]);
            mixed_bending.push_back(pair);
        }
        for(int j=0;j<L.shape(0);j++){
            Link l;l.bind(H,n,L.data()+2*j);auto c=axial.data()+j*3;
            l.rest=c[0];l.k=c[1];l.compression=c[2];
            require(l.rest>0&&l.k>0&&l.compression>=0,"axial parameters");links.push_back(l);
        }
        H.freeze();
    }
    void enable_cycles(D laws) {
        shape(laws,int(laws2.size())*2,7);
        std::vector<AxisCycle> parsed;
        for(int i=0;i<laws.shape(0);++i) {
            const double* f=laws.data()+7*i;
            AxisCycle k{f[0],f[1],f[2],f[3],f[4],f[5],f[6]};
            for(int j=0;j<7;++j)require(std::isfinite(f[j])&&f[j]>=0.,"negative cycle data");
            if(k.end>0.)require(k.p>=2.&&k.tau>0.&&laws2[i/2].z[0]==0.,"incompatible tensile memory law");
            parsed.push_back(k);
        }
        loops.swap(parsed);
        history.resize(tris.size());
    }
    void start_cycles(D previous) {
        require(!loops.empty(),"no cycle law configured");
        bool virgin=previous.size()==0;
        if(!virgin)shape(previous,int(tris.size()),2);
        for(std::size_t i=0;i<tris.size();++i)for(int z=0;z<2;++z){
            const auto &k=loops[2*(tris[i].material/3)+z];
            double w=0.;
            if(k.end>0.)w=virgin?-std::expm1(-k.coordinate(tris[i].prev[z])/k.tau):previous.data()[2*i+z];
            require(std::isfinite(w)&&std::abs(w)<=1.+1.e-12,"invalid cyclic memory");
            history[i].accepted[z]=history[i].trial[z]=w;
        }
    }
    D trial_cycles()const{
        require(!loops.empty(),"no cycle law configured");
        D out({int(tris.size()),2});
        for(std::size_t i=0;i<tris.size();++i)
            for(int z=0;z<2;++z)out.mutable_data()[2*i+z]=history[i].trial[z];
        return out;
    }
    // e=0,1,2 correspond to warp, weft and true shear angle.
    // mode 0: energy, 1: energy and forces, 2: plus GN/tensile tangent,
    // mode 3: remember stresses at the previous accepted time sample.
    py::tuple evaluate(D X,int mode,double visc,double bend_visc,bool fields){
        shape(X,n,3);require(mode>=0&&mode<=3&&visc>=0&&bend_visc>=0,"invalid mode");
        bool second=mode==2,grad=mode==1||second,save=mode==3;
        if(second){H.clear();can_solve=false;}
        Eigen::Map<const Mat> x(X.data(),n,3);
        D g({grad?n:0,3});Eigen::Map<Mat> force(g.mutable_data(),grad?n:0,3);force.setZero();
        D measures({fields?int(tris.size()):0,3});
        D bending(fields?int(hinges.size()):0); D length(fields?int(links.size()):0);
        double ew=0.,ef=0.,es=0.,eb=0.,el=0.,ed=0.;
        for(auto &t:tris){
            const int *v=t.v;
            V p=x.row(v[1])-x.row(v[0]),q=x.row(v[2])-x.row(v[0]);
            V u=t.ax[1]*p+t.ax[2]*q,w=t.ay[1]*p+t.ay[2]*q;
            double a=u.norm(),b=w.norm();
            if(a<1.e-7||b<1.e-7)throw std::domain_error("collapsed yarn axis");
            u/=a;w/=b;
            double c=u.dot(w),sine2=1.-c*c;
            if(sine2<1.e-12)throw std::domain_error("collapsed triangle");
            double ang=std::asin(c),eps[3]={a-1.,b-1.,ang};
            if(save){std::copy(eps,eps+3,t.prev.begin());continue;}
            if(fields)std::copy(eps,eps+3,measures.mutable_data()+3*(&t-tris.data()));
            const auto &law2=laws2[t.material/3];
            double sig[3],k[3],mixed=0.;
            bool coupled=law2.z[0]>0.;
            for(int z=0;z<3;z++){
                double sign=z==2&&ang<0.?-1.:1.;
                const Curve& law=curves[t.material+z];
                auto val=coupled?law2.axis(eps[z]*sign,z):law.eval(eps[z]*sign);
                if(!loops.empty()&&z<2){
                    const auto& k=loops[2*(t.material/3)+z];
                    if(k.end>0.){
                        auto& h=history[&t-tris.data()];
                        val=k.eval(eps[z],t.prev[z],h.accepted[z],h.trial[z],law);
                    }
                }
                double tau=visc*law.nodes[0].stiff,rate=eps[z]-t.prev[z];
                double e=val.energy*t.area;
                if(z==0)ew+=e;else if(z==1)ef+=e;else es+=e;
                ed+=.5*t.area*tau*rate*rate;
                sig[z]=(sign*val.force+tau*rate)*t.area;k[z]=(val.tangent+tau)*t.area;
            }
            if(coupled){
                Value c=law2.cross(eps[0]+eps[1]);
                // The cross term is shared equally for the energy breakdown.
                ew+=.5*c.energy*t.area;ef+=.5*c.energy*t.area;
                sig[0]+=c.force*t.area;sig[1]+=c.force*t.area;
                mixed=c.tangent*t.area;
            }
            if(grad){
                double inv=1./std::sqrt(sine2); V sa=(w-c*u)*(inv/a),sb=(u-c*w)*(inv/b);
                V du[3],dv[3],ds[3];
                for(int i=0;i<3;i++){
                    du[i]=t.ax[i]*u;dv[i]=t.ay[i]*w;ds[i]=t.ax[i]*sa+t.ay[i]*sb;
                    force.row(v[i])+=(sig[0]*du[i]+sig[1]*dv[i]+sig[2]*ds[i]).transpose();
                }
                if(second){
                    // Project out negative compressive geometric modes of the tangent,
                    // not the energy or forces. Compressed yarns can still buckle.
                    double tx=std::max(0.,sig[0]/a),ty=std::max(0.,sig[1]/b);
                    for(int i=0;i<3;i++)for(int j=0;j<3;j++)if(t.slots[i][j]>=0){
                        M &m=H.at(v[j],t.slots[i][j]);
                        m.noalias()+=(k[0]-tx)*du[i]*du[j].transpose()+
                            (k[1]-ty)*dv[i]*dv[j].transpose()+k[2]*ds[i]*ds[j].transpose();
                        if(mixed!=0.)m.noalias()+=mixed*(du[i]+dv[i])*(du[j]+dv[j]).transpose();
                        m.diagonal().array()+=tx*t.ax[i]*t.ax[j]+ty*t.ay[i]*t.ay[j];
                    }
                }
            }
        }
        for(auto &b:hinges){
            const int *v=b.v;
            V e=x.row(v[1])-x.row(v[0]),l=x.row(v[2])-x.row(v[0]),r=x.row(v[3])-x.row(v[0]);
            double len=e.norm();if(len<1.e-10)throw std::domain_error("zero hinge");
            e/=len;V n1=e.cross(l),n2=r.cross(e);
            double lu=n1.norm(),ru=n2.norm();
            if(std::min(lu,ru)<1.e-11)throw std::domain_error("degenerate hinge");
            n1/=lu;n2/=ru;
            double angle=std::atan2(e.dot(n1.cross(n2)),n1.dot(n2));
            double d=angle-b.rest;
            if(d>kPi)d-=2*kPi;else if(d<-kPi)d+=2*kPi;
            if(save){b.prev=d;continue;}
            if(fields)bending.mutable_data()[&b-hinges.data()]=angle;
            double delta=d-b.prev;
            if(delta>kPi)delta-=2*kPi;else if(delta<-kPi)delta+=2*kPi;
            eb+=.5*b.k*d*d;ed+=.5*b.k*bend_visc*delta*delta;
            b.delta=d;b.rate=delta;b.moment=b.k*(d+bend_visc*delta);
            if(grad){
                auto &J=b.J;
                J[2]=-n1/lu;J[3]=-n2/ru;
                J[1]=-(l.dot(e)*J[2]+r.dot(e)*J[3])/len;
                J[0]=-J[1]-J[2]-J[3];
                if(second)b.rank(H,J,b.k*(1.+bend_visc));
            }
        }
        if(!save){
            for(auto &z:mixed_bending){
                auto &a=hinges[z.a];auto &b=hinges[z.b];
                eb+=z.k*a.delta*b.delta;ed+=bend_visc*z.k*a.rate*b.rate;
                if(grad){
                    a.moment+=z.k*(b.delta+bend_visc*b.rate);
                    b.moment+=z.k*(a.delta+bend_visc*a.rate);
                    if(second)z.add(H,a,b,z.k*(1.+bend_visc));
                }
            }
            if(grad)for(auto &b:hinges)
                for(int j=0;j<4;j++)force.row(b.v[j])+=(b.moment*b.J[j]).transpose();
        }
        for(auto &l:links){
            int i=l.v[0],j=l.v[1];
            V e=x.row(i)-x.row(j);
            double len=e.norm();
            if(len<1.e-10)throw std::domain_error("zero axial element");
            if(save){l.prev=len;continue;}
            if(fields)length.mutable_data()[&l-links.data()]=len;
            double d=len-l.rest,k=l.k*(d>=0?1.:l.compression);
            el+=.5*k*d*d;
            if(grad&&k>0){
                V unit=e/len;
                force.row(i)+=(k*d*unit).transpose();force.row(j)-=(k*d*unit).transpose();
                if(second){
                    double r=std::max(0.,k*d/len);
                    M m=(k-r)*unit*unit.transpose();m.diagonal().array()+=r;
                    H.at(i,l.slots[0][0])+=m;H.at(j,l.slots[1][1])+=m;
                    H.at(std::min(i,j),std::max(l.slots[0][1],l.slots[1][0]))-=m;
                }
            }
        }
        if(second)can_solve=true;
        return py::make_tuple(py::make_tuple(ew,ef,es,eb,el,ed),g,measures,bending,length);
    }
    D solve(D rhs,D diag,I columns,I rows,D values,I fixed){
        require(can_solve,"assemble the tangent before solving");can_solve=false;
        return H.solve(rhs,diag,columns,rows,values,fixed);
    }
};
PYBIND11_MODULE(_woven,m) {
    py::class_<Model>(m,"Model")
        .def(py::init<int,I,D,I,D,I,D,py::list,D,I,D>())
        .def("enable_cycles",&Model::enable_cycles)
        .def("start_cycles",&Model::start_cycles)
        .def("trial_cycles",&Model::trial_cycles)
        .def("evaluate",&Model::evaluate).def("solve",&Model::solve);
}
